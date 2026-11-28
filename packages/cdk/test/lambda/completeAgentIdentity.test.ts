import { invokeHandler } from './api/testApp';

const mockSend = jest.fn();
jest.mock('@aws-sdk/client-bedrock-agentcore', () => ({
  ...jest.requireActual('@aws-sdk/client-bedrock-agentcore'),
  BedrockAgentCoreClient: jest.fn(() => ({ send: mockSend })),
}));
const mockVerify = jest.fn();
jest.mock('../../lambda/utils/auth', () => ({
  verifyToken: (...args: unknown[]) => mockVerify(...args),
}));

import { handler } from '../../lambda/completeAgentIdentity';

const call = (body: unknown, token?: string) =>
  invokeHandler(handler, {
    user: 'alice',
    body,
    headers: token ? { authorization: `Bearer ${token}` } : {},
  });

beforeEach(() => {
  mockSend.mockReset();
  mockSend.mockResolvedValue({});
  mockVerify.mockReset();
  mockVerify.mockImplementation(async (t: string) =>
    t === 'good' ? { sub: 's' } : undefined
  );
});

describe("completing a user's consent (#1882)", () => {
  test("binds the session to the user's id token", async () => {
    const res = await call({ sessionUri: 'urn:session' }, 'good');
    expect(res.statusCode).toBe(200);
    expect(mockSend.mock.calls[0][0].input).toEqual({
      sessionUri: 'urn:session',
      userIdentifier: { userToken: 'good' },
    });
  });

  test('needs a session', async () => {
    expect((await call({}, 'good')).statusCode).toBe(400);
    expect(mockSend).not.toHaveBeenCalled();
  });

  test('needs a verified id token', async () => {
    expect(
      (await call({ sessionUri: 'urn:session' }, 'forged')).statusCode
    ).toBe(401);
    expect((await call({ sessionUri: 'urn:session' })).statusCode).toBe(401);
    expect(mockSend).not.toHaveBeenCalled();
  });

  test('answers 400 when AgentCore refuses the session', async () => {
    mockSend.mockRejectedValue(new Error('expired'));
    expect((await call({ sessionUri: 'urn:session' }, 'good')).statusCode).toBe(
      400
    );
  });
});
