import { describe, expect, it } from 'vitest';
import { isConnectLink, requestToResend } from '../../src/utils/agentIdentity';

const LINK =
  '[Connect (GitHub)](https://bedrock-agentcore.ap-northeast-1.amazonaws.com/identities/oauth2/authorize?request_uri=x)';

describe('requestToResend', () => {
  it('is the last request when the agent answered it with a link to connect', () => {
    expect(
      requestToResend([
        { role: 'user', content: 'first' },
        { role: 'assistant', content: 'ok' },
        { role: 'user', content: 'What is my GitHub login?' },
        { role: 'assistant', content: `Connect GitHub first: ${LINK}` },
      ])
    ).toBe('What is my GitHub login?');
  });

  it('is null when the last answer has no link to connect', () => {
    expect(
      requestToResend([
        { role: 'user', content: 'What is my GitHub login?' },
        { role: 'assistant', content: 'Your login is octocat.' },
      ])
    ).toBeNull();
  });

  it('is null when the user has already sent something else', () => {
    expect(
      requestToResend([
        { role: 'user', content: 'What is my GitHub login?' },
        { role: 'assistant', content: LINK },
        { role: 'user', content: 'never mind' },
      ])
    ).toBeNull();
  });

  it('ignores links to other sites', () => {
    expect(
      requestToResend([
        { role: 'user', content: 'Find the docs' },
        {
          role: 'assistant',
          content: '[docs](https://docs.aws.amazon.com/bedrock-agentcore/)',
        },
      ])
    ).toBeNull();
  });
});

describe('isConnectLink', () => {
  it('is true for the consent page of AgentCore Identity', () => {
    expect(
      isConnectLink(
        'https://bedrock-agentcore.ap-northeast-1.amazonaws.com/identities/oauth2/authorize?request_uri=x'
      )
    ).toBe(true);
  });

  it('is false for other links, even ones that mention it', () => {
    expect(
      isConnectLink('https://docs.aws.amazon.com/bedrock-agentcore/')
    ).toBe(false);
    expect(
      isConnectLink(
        'https://example.com/?next=https://bedrock-agentcore.ap-northeast-1.amazonaws.com/'
      )
    ).toBe(false);
  });
});
