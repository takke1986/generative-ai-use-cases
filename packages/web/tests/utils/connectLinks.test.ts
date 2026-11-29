import { describe, expect, it } from 'vitest';
import { keepFirstConnectLink } from '../../src/utils/connectLinks';

const link = (id: string) =>
  `[Connect](https://bedrock-agentcore.ap-northeast-1.amazonaws.com/identities/oauth2/authorize?request_uri=${id})`;

describe('keepFirstConnectLink', () => {
  it('keeps the first Connect link and drops the lines of later ones', () => {
    const text = [
      'Connect first:',
      '',
      `- ${link('a')} (directory)`,
      `- ${link('b')} (calendar)`,
      '',
      'Then I will send it again.',
    ].join('\n');
    expect(keepFirstConnectLink(text)).toBe(
      [
        'Connect first:',
        '',
        `- ${link('a')} (directory)`,
        '',
        'Then I will send it again.',
      ].join('\n')
    );
  });

  it('leaves other links and answers without Connect links as they are', () => {
    const text = '[Docs](https://example.com)\n[Docs](https://example.com)';
    expect(keepFirstConnectLink(text)).toBe(text);
  });
});
