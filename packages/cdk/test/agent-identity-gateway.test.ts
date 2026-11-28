import * as cdk from 'aws-cdk-lib';
import {
  BUNDLING_STACKS,
  DISABLE_ASSET_STAGING_CONTEXT,
} from 'aws-cdk-lib/cx-api';
import { processedStackInputSchema } from '../lib/stack-input';
import { createStacks } from '../lib/create-stacks';
import { stackInput } from './stack-input.fixture';

type Resource = { Type: string; Properties?: Record<string, any> }; // eslint-disable-line @typescript-eslint/no-explicit-any

const PROVIDER =
  'arn:aws:bedrock-agentcore:us-east-1:123456890123:token-vault/default/oauth2credentialprovider/genu-github';

const mainStack = (input: Partial<typeof stackInput>) => {
  const app = new cdk.App({
    context: {
      [BUNDLING_STACKS]: [],
      [DISABLE_ASSET_STAGING_CONTEXT]: true,
    },
  });
  createStacks(
    app,
    processedStackInputSchema.parse({ ...stackInput, ...input })
  );
  const stack = app
    .synth()
    .stacks.find((s) => s.stackName.startsWith('GenerativeAiUseCasesStack'))!;
  return Object.values(stack.template.Resources as Record<string, Resource>);
};

const ofType = (resources: Resource[], type: string) =>
  resources.filter((r) => r.Type === type);

describe('external services as the user through a gateway (#1882)', () => {
  test('is created only with the GitHub credential provider', () => {
    expect(
      ofType(
        mainStack({ agentBuilderEnabled: true }),
        'AWS::BedrockAgentCore::Gateway'
      )
    ).toHaveLength(0);
    expect(
      ofType(
        mainStack({
          agentBuilderEnabled: true,
          agentBuilderGitHubCredentialProviderArn: PROVIDER,
        }),
        'AWS::BedrockAgentCore::Gateway'
      )
    ).toHaveLength(1);
  });

  test("takes the user's id token, and asks GitHub for the user's own token", () => {
    const resources = mainStack({
      agentBuilderEnabled: true,
      agentBuilderGitHubCredentialProviderArn: PROVIDER,
    });
    const [gateway] = ofType(resources, 'AWS::BedrockAgentCore::Gateway');
    expect(gateway.Properties!.AuthorizerType).toBe('CUSTOM_JWT');
    expect(
      gateway.Properties!.ProtocolConfiguration.Mcp.SupportedVersions
    ).toEqual(['2025-11-25']);
    const jwt = gateway.Properties!.AuthorizerConfiguration.CustomJWTAuthorizer;
    expect(JSON.stringify(jwt.AllowedAudience)).toContain('UserPoolclient');

    const [target] = ofType(resources, 'AWS::BedrockAgentCore::GatewayTarget');
    const oauth =
      target.Properties!.CredentialProviderConfigurations[0].CredentialProvider
        .OauthCredentialProvider;
    expect(oauth.ProviderArn).toBe(PROVIDER);
    expect(oauth.GrantType).toBe('AUTHORIZATION_CODE');
    expect(JSON.stringify(oauth.DefaultReturnUrl)).toContain('/oauth/callback');
    const tools = JSON.parse(
      target.Properties!.TargetConfiguration.Mcp.McpServer.McpToolSchema
        .InlinePayload
    ).tools.map((t: { name: string }) => t.name);
    expect(tools).toContain('get_me');
    // read-only tools only
    expect(
      tools.some((n: string) => /create|delete|merge|push|write/.test(n))
    ).toBe(false);
  });

  test('is published to the runtimes', () => {
    const json = JSON.stringify(
      mainStack({
        agentBuilderEnabled: true,
        agentBuilderGitHubCredentialProviderArn: PROVIDER,
      })
    );
    expect(json).toContain('\\"gatewayUrl\\":');
  });

  test('lets the API complete consents with the OAuth client secret', () => {
    // CompleteResourceTokenAuth reads the secret with the caller's role
    const apiPolicy = ofType(
      mainStack({
        agentBuilderEnabled: true,
        agentBuilderGitHubCredentialProviderArn: PROVIDER,
      }),
      'AWS::IAM::Policy'
    ).find((r) => JSON.stringify(r).includes('APIApiHandlerServiceRole'))!;
    const json = JSON.stringify(apiPolicy);
    expect(json).toContain('bedrock-agentcore:CompleteResourceTokenAuth');
    expect(json).toContain('secretsmanager:GetSecretValue');
    expect(json).toContain('bedrock-agentcore-identity!default/oauth2/*');
  });
});
