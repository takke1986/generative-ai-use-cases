import { ApprovedToolCall } from 'generative-ai-use-cases';

/** An event of Microsoft 365, as far as the approval card shows it */
export type EventDetails = {
  subject?: string;
  start?: { dateTime?: string; timeZone?: string };
  end?: { dateTime?: string; timeZone?: string };
  location?: { displayName?: string };
  attendees?: { emailAddress?: { address?: string; name?: string } }[];
  isOnlineMeeting?: boolean;
};

/**
 * Approval buttons for calls that act at once, such as an event that sends
 * invitations. The runtime cancels the call and writes a `genuapproval` block
 * with the request's nonce; only blocks with the nonce of the latest request
 * get a button, so a block that the model writes (for example when an email
 * tells it to) does not. Pressing the button sends the call back to run as
 * approved.
 */

export const APPROVAL_LANGUAGE = 'genuapproval';
const APPROVE_EVENT = 'genu-approve-tool-call';

let currentNonce = '';

/** A new nonce for a request; earlier blocks lose their buttons */
export const newApprovalNonce = (): string => {
  currentNonce = crypto.randomUUID();
  return currentNonce;
};

// `to`: where a held Teams message or task goes, and `names`: the assignees of
// the tasks by user id, and `event`: the event to change or cancel as it is now,
// all looked up by the runtime. They are shown only; the approved call that is
// sent back has the ids.
export type ApprovalBlock = ApprovedToolCall & {
  nonce: string;
  to?: string;
  names?: Record<string, string>;
  event?: EventDetails | null;
};

/** The block's call, or null when it is not one of the latest request's */
export const parseApprovalBlock = (code: string): ApprovalBlock | null => {
  try {
    const block = JSON.parse(code);
    if (
      !currentNonce ||
      block?.nonce !== currentNonce ||
      typeof block.tool !== 'string' ||
      typeof block.input !== 'object' ||
      block.input === null
    ) {
      return null;
    }
    return block as ApprovalBlock;
  } catch {
    return null;
  }
};

/** Asks the chat to send the approved call */
export const approveToolCall = (call: ApprovedToolCall): void => {
  // The nonce is used once
  currentNonce = '';
  window.dispatchEvent(new CustomEvent(APPROVE_EVENT, { detail: call }));
};

/** Calls back with each call the user approves */
export const subscribeApprovals = (
  onApprove: (call: ApprovedToolCall) => void
): (() => void) => {
  const listener = (e: Event) =>
    onApprove((e as CustomEvent<ApprovedToolCall>).detail);
  window.addEventListener(APPROVE_EVENT, listener);
  return () => window.removeEventListener(APPROVE_EVENT, listener);
};

const pad = (n: number) => String(n).padStart(2, '0');

/**
 * "2026-12-03 10:00 - 10:30 (Tokyo Standard Time)". Microsoft 365 returns the
 * times of an existing event in UTC; those are shown in the browser's time zone.
 */
export const eventPeriod = (event: EventDetails): string => {
  const local = (value?: { dateTime?: string; timeZone?: string }) => {
    const text = value?.dateTime ?? '';
    if (!text || value?.timeZone !== 'UTC') {
      return text.replace('T', ' ').slice(0, 16);
    }
    const d = new Date(`${text.slice(0, 19)}Z`);
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  };
  const start = local(event.start);
  const end = local(event.end);
  const sameDay = start.slice(0, 10) === end.slice(0, 10);
  const zone = event.start?.timeZone ?? event.end?.timeZone;
  return (
    [start, sameDay ? end.slice(11) : end].filter(Boolean).join(' - ') +
    (zone && zone !== 'UTC' ? ` (${zone})` : '')
  );
};
