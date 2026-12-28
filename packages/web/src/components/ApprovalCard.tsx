import React, { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { PiCalendarCheck, PiChatText, PiListChecks } from 'react-icons/pi';
import Button from './Button';
import { approveToolCall, parseApprovalBlock } from '../utils/approval';

type EventInput = {
  subject?: string;
  start?: { dateTime?: string; timeZone?: string };
  end?: { dateTime?: string; timeZone?: string };
  attendees?: { emailAddress?: { address?: string; name?: string } }[];
  isOnlineMeeting?: boolean;
};

type TaskInput = {
  title?: string;
  dueDateTime?: string;
  assignments?: Record<string, unknown>;
};

// "2026-12-03T10:00:00" → "2026-12-03 10:00"
const time = (value?: string) => (value ?? '').replace('T', ' ').slice(0, 16);

/**
 * The approval button for a call that the runtime held back, such as an
 * event that sends invitations. Shown only for the latest request's blocks.
 */
const ApprovalCard: React.FC<{ code: string }> = ({ code }) => {
  const { t } = useTranslation();
  const block = useMemo(() => parseApprovalBlock(code), [code]);
  const [done, setDone] = useState<null | 'approved' | 'declined'>(null);

  const buttons = done ? (
    <p className="mt-2 text-xs text-gray-500">
      {t(`agent_builder.approval_${done}`)}
    </p>
  ) : (
    <div className="mt-3 flex gap-2">
      <Button
        onClick={() => {
          if (!block) return;
          setDone('approved');
          approveToolCall({ tool: block.tool, input: block.input });
        }}>
        {t('agent_builder.approval_approve')}
      </Button>
      <Button outlined onClick={() => setDone('declined')}>
        {t('agent_builder.approval_decline')}
      </Button>
    </div>
  );

  if (!block) {
    return (
      <p className="not-prose text-xs text-gray-400">
        {t('agent_builder.approval_expired')}
      </p>
    );
  }

  // A Teams message: who it goes to is in the chat, so show the text to send
  const isChannel = block.tool.endsWith('sendChannelMessage');
  if (block.tool.endsWith('sendChatMessage') || isChannel) {
    const message = block.input as {
      chatId?: string;
      body?: { content?: string };
    };
    return (
      <div className="not-prose my-2 rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm">
        <div className="mb-2 flex items-center gap-1 font-semibold">
          <PiChatText />
          {t(
            isChannel
              ? 'agent_builder.approval_channel_title'
              : 'agent_builder.approval_chat_title'
          )}
        </div>
        <p className="whitespace-pre-wrap rounded bg-white p-2">
          {message.body?.content}
        </p>
        {block.to ? (
          <p className="mt-1 text-xs text-gray-700">
            {t('agent_builder.approval_to', { to: block.to })}
          </p>
        ) : (
          !isChannel && (
            <p className="mt-1 break-all text-xs text-gray-500">
              {t('agent_builder.approval_chat_id', {
                id: message.chatId ?? '',
              })}
            </p>
          )
        )}
        {buttons}
      </div>
    );
  }

  if (block.tool.endsWith('createTask')) {
    const tasks = (block.input as { tasks?: TaskInput[] }).tasks ?? [];
    return (
      <div className="not-prose my-2 rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm">
        <div className="mb-2 flex items-center gap-1 font-semibold">
          <PiListChecks />
          {t('agent_builder.approval_task_title')}
        </div>
        <ul className="space-y-1">
          {tasks.map((task, i) => (
            <li key={i} className="rounded bg-white p-2">
              <div>{task.title}</div>
              <div className="text-xs text-gray-700">
                {t('agent_builder.approval_task_detail', {
                  assignees:
                    Object.keys(task.assignments ?? {})
                      .map((id) => block.names?.[id] ?? id)
                      .join(', ') || '-',
                  due: task.dueDateTime?.slice(0, 10) ?? '-',
                })}
              </div>
            </li>
          ))}
        </ul>
        {block.to && (
          <p className="mt-1 text-xs text-gray-700">
            {t('agent_builder.approval_task_plan', { plan: block.to })}
          </p>
        )}
        {buttons}
      </div>
    );
  }

  const event = block.input as EventInput;
  // "2026-12-03 10:00 - 10:30 (Tokyo Standard Time)"
  const period = `${time(event.start?.dateTime)} - ${time(event.end?.dateTime).slice(11)} (${event.start?.timeZone ?? ''})`;
  return (
    <div className="not-prose my-2 rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm">
      <div className="mb-2 flex items-center gap-1 font-semibold">
        <PiCalendarCheck />
        {t('agent_builder.approval_title')}
      </div>
      <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
        <dt className="text-gray-500">{t('agent_builder.approval_subject')}</dt>
        <dd>{event.subject}</dd>
        <dt className="text-gray-500">{t('agent_builder.approval_time')}</dt>
        <dd>{period}</dd>
        <dt className="text-gray-500">
          {t('agent_builder.approval_attendees')}
        </dt>
        <dd>
          {(event.attendees ?? [])
            .map((a) => a.emailAddress?.address)
            .filter(Boolean)
            .join(', ') || '-'}
        </dd>
        <dt className="text-gray-500">{t('agent_builder.approval_teams')}</dt>
        <dd>
          {event.isOnlineMeeting
            ? t('agent_builder.approval_yes')
            : t('agent_builder.approval_no')}
        </dd>
      </dl>
      {buttons}
    </div>
  );
};

export default ApprovalCard;
