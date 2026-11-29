import { describe, it, expect, vi } from 'vitest';
import {
  approveToolCall,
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
