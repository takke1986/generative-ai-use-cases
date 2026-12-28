import * as cdk from 'aws-cdk-lib';
import {
  BUNDLING_STACKS,
  DISABLE_ASSET_STAGING_CONTEXT,
} from 'aws-cdk-lib/cx-api';
import {
  processedStackInputSchema,
  stackInputSchema,
} from '../lib/stack-input';
import { createStacks } from '../lib/create-stacks';
import { stackInput } from './stack-input.fixture';

type Resource = { Type: string; Properties?: Record<string, any> }; // eslint-disable-line @typescript-eslint/no-explicit-any

const PROVIDER =
  'arn:aws:bedrock-agentcore:us-east-1:123456890123:token-vault/default/oauth2credentialprovider/genu-github';

const MICROSOFT365_PROVIDER =
  'arn:aws:bedrock-agentcore:us-east-1:123456890123:token-vault/default/oauth2credentialprovider/genu-microsoft365';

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

  test('connects Microsoft 365 with its own OAuth client, as an OpenAPI target', () => {
    const resources = mainStack({
      agentBuilderEnabled: true,
      agentBuilderMicrosoft365CredentialProviderArn: MICROSOFT365_PROVIDER,
    });
    expect(ofType(resources, 'AWS::BedrockAgentCore::Gateway')).toHaveLength(1);
    const targets = ofType(resources, 'AWS::BedrockAgentCore::GatewayTarget');
    // Only the services the deployment configured
    expect(targets.map((t) => t.Properties!.Name)).toEqual([
      'microsoft365',
      'microsoft365directory',
      'microsoft365teams',
      'microsoft365files',
      'microsoft365meetings',
      'microsoft365mail',
      'microsoft365planner',
    ]);

    const [target] = targets;
    const oauth =
      target.Properties!.CredentialProviderConfigurations[0].CredentialProvider
        .OauthCredentialProvider;
    expect(oauth.ProviderArn).toBe(MICROSOFT365_PROVIDER);
    expect(oauth.GrantType).toBe('AUTHORIZATION_CODE');
    expect(oauth.Scopes).toEqual(
      expect.arrayContaining([
        'offline_access',
        'User.ReadBasic.All',
        'Mail.ReadWrite',
        'Calendars.ReadWrite',
        'Chat.Read',
        'ChatMessage.Send',
      ])
    );
    // Mail.Send is not asked for: replies are kept as drafts
    expect(oauth.Scopes).not.toContain('Mail.Send');

    const spec = JSON.parse(
      target.Properties!.TargetConfiguration.Mcp.OpenApiSchema.InlinePayload
    );
    expect(spec.servers[0].url).toBe('https://graph.microsoft.com/v1.0');
    const operations = Object.values(spec.paths).flatMap((path) =>
      Object.values(path as Record<string, { operationId: string }>).map(
        (op) => op.operationId
      )
    );
    expect(operations).toEqual(
      expect.arrayContaining([
        'listInboxMessages',
        'createReplyDraft',
        'findMeetingTimes',
        'createEvent',
      ])
    );
    // Only the user's own mailbox and calendar, and nothing that sends mail
    expect(Object.keys(spec.paths).every((p) => p.startsWith('/me'))).toBe(
      true
    );

    // Colleagues with their department, read only, from the beta endpoint
    const directory = JSON.parse(
      targets[1].Properties!.TargetConfiguration.Mcp.OpenApiSchema.InlinePayload
    );
    expect(directory.servers[0].url).toBe('https://graph.microsoft.com/beta');
    expect(Object.keys(directory.paths)).toEqual(['/users']);
    expect(Object.keys(directory.paths['/users'])).toEqual(['get']);
    const select = directory.paths['/users'].get.parameters.find(
      (p: { name: string }) => p.name === 'select'
    );
    expect(select.schema.enum[0]).toContain('department');
    // Both use the same OAuth client and scopes
    expect(targets[1].Properties!.CredentialProviderConfigurations).toEqual(
      target.Properties!.CredentialProviderConfigurations
    );
    expect(
      Object.keys(spec.paths).some((p) => /sendMail|\/send$|\/reply$/.test(p))
    ).toBe(false);
  });

  test('connects both services when both are configured', () => {
    const targets = ofType(
      mainStack({
        agentBuilderEnabled: true,
        agentBuilderGitHubCredentialProviderArn: PROVIDER,
        agentBuilderMicrosoft365CredentialProviderArn: MICROSOFT365_PROVIDER,
      }),
      'AWS::BedrockAgentCore::GatewayTarget'
    );
    expect(targets.map((t) => t.Properties!.Name).sort()).toEqual([
      'github',
      'microsoft365',
      'microsoft365directory',
      'microsoft365files',
      'microsoft365mail',
      'microsoft365meetings',
      'microsoft365planner',
      'microsoft365teams',
    ]);
  });
});

describe('consent portal', () => {
  const withPortal = {
    agentBuilderEnabled: true,
    agentBuilderMicrosoft365CredentialProviderArn: MICROSOFT365_PROVIDER,
    samlAuthEnabled: true,
    samlCognitoDomainName: 'example.auth.us-east-1.amazoncognito.com',
    samlCognitoFederatedIdentityProviderName: 'EntraID',
    agentBuilderConsentPortalEnabled: true,
  };

  test('lets users connect on the portal, signing in through the SAML provider', () => {
    const resources = mainStack(withPortal);
    const [portal] = ofType(resources, 'AWS::BedrockAgentCore::ConsentPortal');
    expect(portal.Properties!.Sources).toEqual([
      expect.objectContaining({ Type: 'agentcore-gateway' }),
    ]);
    expect(portal.Properties!.IdpConfig.Scopes).toEqual([
      'openid',
      'email',
      'profile',
    ]);
    const portalClient = ofType(resources, 'AWS::Cognito::UserPoolClient').find(
      (c) => c.Properties!.ClientName === 'consent-portal'
    )!;
    expect(portalClient.Properties!.GenerateSecret).toBe(true);
    expect(portalClient.Properties!.SupportedIdentityProviders).toEqual([
      'EntraID',
    ]);
    // Cognito access tokens get aud for the portal
    const [pool] = ofType(resources, 'AWS::Cognito::UserPool');
    expect(
      pool.Properties!.LambdaConfig.PreTokenGenerationConfig.LambdaVersion
    ).toBe('V2_0');
    // Consent returns to the portal, not to the web client
    for (const target of ofType(
      resources,
      'AWS::BedrockAgentCore::GatewayTarget'
    )) {
      const returnUrl =
        target.Properties!.CredentialProviderConfigurations[0]
          .CredentialProvider.OauthCredentialProvider.DefaultReturnUrl;
      expect(JSON.stringify(returnUrl)).toContain('/connect/callback');
    }
  });

  test('is not created by default, and needs SAML', () => {
    const { agentBuilderConsentPortalEnabled: _, ...withoutPortal } =
      withPortal;
    void _;
    expect(
      ofType(mainStack(withoutPortal), 'AWS::BedrockAgentCore::ConsentPortal')
    ).toHaveLength(0);
    expect(() =>
      stackInputSchema.parse({
        ...stackInput,
        ...withPortal,
        samlAuthEnabled: false,
      })
    ).toThrow(/agentBuilderConsentPortalEnabled/);
  });
});
