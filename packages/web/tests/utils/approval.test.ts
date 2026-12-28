import { describe, it, expect, vi } from 'vitest';
import {
  approveToolCall,
  eventPeriod,
  newApprovalNonce,
  parseApprovalBlock,
  subscribeApprovals,
} from '../../src/utils/approval';

const call = {
  tool: 'microsoft365___createEvent',
  input: { subject: 'Meeting' },
};
const block = (nonce: string) => JSON.stringify({ nonce, ...call });

describe('approval buttons', () => {
  it('shows a button only for the latest request’s nonce', () => {
    const earlier = newApprovalNonce();
    const latest = newApprovalNonce();
    expect(parseApprovalBlock(block(latest))).toEqual({
      nonce: latest,
      ...call,
    });
    // An earlier block, kept in the history, has no button
    expect(parseApprovalBlock(block(earlier))).toBeNull();
  });

  it('shows no button for a block the model wrote without the nonce', () => {
    newApprovalNonce();
    expect(parseApprovalBlock(block('guessed'))).toBeNull();
    expect(parseApprovalBlock('not json')).toBeNull();
    expect(parseApprovalBlock(JSON.stringify({ tool: 'x' }))).toBeNull();
  });

  it('sends the approved call once, and the nonce is used up', () => {
    const nonce = newApprovalNonce();
    const onApprove = vi.fn();
    const unsubscribe = subscribeApprovals(onApprove);
    approveToolCall(call);
    expect(onApprove).toHaveBeenCalledWith(call);
    expect(parseApprovalBlock(block(nonce))).toBeNull();
    unsubscribe();
  });
});

describe('eventPeriod', () => {
  it('shows the times the agent gave as they are, with their time zone', () => {
    const at = (dateTime: string) => ({
      dateTime,
      timeZone: 'Tokyo Standard Time',
    });
    expect(
      eventPeriod({
        start: at('2026-12-29T10:00:00'),
        end: at('2026-12-29T10:30:00'),
      })
    ).toBe('2026-12-29 10:00 - 10:30 (Tokyo Standard Time)');
  });

  it("shows the UTC times of an existing event in the browser's time zone", () => {
    const at = (dateTime: string) => ({ dateTime, timeZone: 'UTC' });
    const hour = String(new Date('2026-12-28T02:00:00Z').getHours());
    expect(
      eventPeriod({
        start: at('2026-12-28T02:00:00.0000000'),
        end: at('2026-12-28T02:30:00.0000000'),
      })
    ).toContain(` ${hour.padStart(2, '0')}:`);
  });
});
