import React, { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { PiCalendarCheck, PiChatText, PiListChecks } from 'react-icons/pi';
import Button from './Button';
import {
  approveToolCall,
  EventDetails,
  eventPeriod,
  parseApprovalBlock,
} from '../utils/approval';

type TaskInput = {
  title?: string;
  dueDateTime?: string;
  assignments?: Record<string, unknown>;
};

const attendeesOf = (event: EventDetails) =>
  (event.attendees ?? [])
    .map((a) => a.emailAddress?.address)
    .filter(Boolean)
    .join(', ') || '-';

/** The details of an event that are given, one per line */
const EventRows: React.FC<{ event: EventDetails }> = ({ event }) => {
  const { t } = useTranslation();
  const rows: [string, string | undefined][] = [
    ['approval_subject', event.subject],
    ['approval_time', event.start || event.end ? eventPeriod(event) : ''],
    ['approval_location', event.location?.displayName],
    ['approval_attendees', event.attendees && attendeesOf(event)],
  ];
  return (
    <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
      {rows
        .filter(([, value]) => value)
        .map(([label, value]) => (
          <React.Fragment key={label}>
            <dt className="text-gray-500">{t(`agent_builder.${label}`)}</dt>
            <dd>{value}</dd>
          </React.Fragment>
        ))}
    </dl>
  );
};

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

  // A change to an event: what it is now, and what changes
  const isUpdate = block.tool.endsWith('updateEvent');
  if (isUpdate || /(cancel|delete)Event$/.test(block.tool)) {
    const comment = (block.input as { comment?: string }).comment;
    return (
      <div className="not-prose my-2 rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm">
        <div className="mb-2 flex items-center gap-1 font-semibold">
          <PiCalendarCheck />
          {t(
            isUpdate
              ? 'agent_builder.approval_update_title'
              : 'agent_builder.approval_cancel_title'
          )}
        </div>
        <div className="rounded bg-white p-2">
          {block.event ? (
            <>
              <p className="mb-1 text-xs font-semibold text-gray-600">
                {t('agent_builder.approval_current')}
              </p>
              <EventRows event={block.event} />
            </>
          ) : (
            <p className="text-red-700">
              {t('agent_builder.approval_unknown_event')}
            </p>
          )}
        </div>
        {isUpdate && (
          <div className="mt-2 rounded bg-white p-2">
            <p className="mb-1 text-xs font-semibold text-gray-600">
              {t('agent_builder.approval_changes')}
            </p>
            <EventRows event={block.input as EventDetails} />
          </div>
        )}
        {comment && (
          <p className="mt-2 whitespace-pre-wrap">
            {t('agent_builder.approval_comment', { comment })}
          </p>
        )}
        {buttons}
      </div>
    );
  }

  const event = block.input as EventDetails;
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
        <dd>{eventPeriod(event)}</dd>
        <dt className="text-gray-500">
          {t('agent_builder.approval_attendees')}
        </dt>
        <dd>{attendeesOf(event)}</dd>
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
