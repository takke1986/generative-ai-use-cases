import { Construct } from 'constructs';
import { Stack } from 'aws-cdk-lib';
import {
  CfnConsentPortal,
  CfnGateway,
  CfnGatewayTarget,
  CfnOAuth2CredentialProvider,
} from 'aws-cdk-lib/aws-bedrockagentcore';
import {
  LambdaVersion,
  OAuthScope,
  UserPool,
  UserPoolClientIdentityProvider,
  UserPoolOperation,
} from 'aws-cdk-lib/aws-cognito';
import {
  Code,
  Function as LambdaFunction,
  Runtime,
} from 'aws-cdk-lib/aws-lambda';
import {
  AwsCustomResource,
  AwsCustomResourcePolicy,
  PhysicalResourceId,
} from 'aws-cdk-lib/custom-resources';
import {
  Effect,
  IGrantable,
  PolicyStatement,
  Role,
  ServicePrincipal,
} from 'aws-cdk-lib/aws-iam';
import * as fs from 'fs';
import * as path from 'path';

// URL elicitation (the consent link for a user) needs this MCP version
const MCP_VERSION = '2025-11-25';
const GITHUB_MCP_ENDPOINT = 'https://api.githubcopilot.com/mcp';
// Read-only tools of the GitHub MCP server, given up front so that the
// target is ready without an administrator's consent during deployment
const GITHUB_TOOLS = fs.readFileSync(
  path.join(__dirname, 'agent-identity', 'github-tools.json'),
  'utf8'
);

// The user's own mail and calendar through Microsoft Graph: read mail, save
// reply drafts (never send), find free times and add events
const MICROSOFT365_OPENAPI = fs.readFileSync(
  path.join(__dirname, 'agent-identity', 'microsoft365-openapi.json'),
  'utf8'
);
// Search of all the user's mail. Graph beta, for the same reason as below.
const MICROSOFT365_MAIL_OPENAPI = fs.readFileSync(
  path.join(__dirname, 'agent-identity', 'microsoft365-mail-openapi.json'),
  'utf8'
);
// People in the organization with their department. Graph's v1.0 endpoint
// returns the department only with $select, a name that tool definitions do
// not allow, so this lookup uses the beta endpoint, where select takes no $.
const MICROSOFT365_DIRECTORY_OPENAPI = fs.readFileSync(
  path.join(__dirname, 'agent-identity', 'microsoft365-directory-openapi.json'),
  'utf8'
);
// The user's Teams chats: read them, and send messages (each one approved by
// the user in GenU). Graph beta, to list chats with their members.
const MICROSOFT365_TEAMS_OPENAPI = fs.readFileSync(
  path.join(__dirname, 'agent-identity', 'microsoft365-teams-openapi.json'),
  'utf8'
);
// The SharePoint and OneDrive files the user can open: search and recent
const MICROSOFT365_FILES_OPENAPI = fs.readFileSync(
  path.join(__dirname, 'agent-identity', 'microsoft365-files-openapi.json'),
  'utf8'
);
// Transcripts of the user's Teams meetings, for minutes
const MICROSOFT365_MEETINGS_OPENAPI = fs.readFileSync(
  path.join(__dirname, 'agent-identity', 'microsoft365-meetings-openapi.json'),
  'utf8'
);
// Planner: the plans of the user's teams, and their tasks. Tasks are added only
// after the user approves them in GenU.
const MICROSOFT365_PLANNER_OPENAPI = fs.readFileSync(
  path.join(__dirname, 'agent-identity', 'microsoft365-planner-openapi.json'),
  'utf8'
);
// Delegated Microsoft Graph permissions the user consents to. offline_access
// lets AgentCore Identity refresh the user's token.
export const MICROSOFT365_SCOPES = [
  'openid',
  'offline_access',
  'User.Read',
  // Colleagues' names and addresses, to invite them
  'User.ReadBasic.All',
  'Mail.ReadWrite',
  'Calendars.ReadWrite',
  // Teams chats: read them, and send a message the user approved
  'Chat.Read',
  'ChatMessage.Send',
  // Team channels: list them, read posts, and post what the user approved
  'Team.ReadBasic.All',
  'Channel.ReadBasic.All',
  'ChannelMessage.Read.All',
  'ChannelMessage.Send',
  // SharePoint and OneDrive search
  'Files.Read.All',
  'Sites.Read.All',
  // Meeting transcripts: find the meeting of an event, then its transcript
  'OnlineMeetings.Read',
  'OnlineMeetingTranscript.Read.All',
  // Planner tasks: list, add what the user approved, and mark as done
  'Tasks.ReadWrite',
];

/** The path of the web client that completes a user's consent */
export const OAUTH_CALLBACK_PATH = '/oauth/callback';
/** Where a service returns the user after consent on the consent portal */
export const CONSENT_PORTAL_CONNECT_CALLBACK_PATH = '/connect/callback';
const CONSENT_PORTAL_SCOPES = ['openid', 'email', 'profile'];

// Adds aud to access tokens. The consent portal checks the access token of
// the user's sign-in, and Cognito access tokens have client_id but no aud.
// Cognito only allows aud to be the session's own app client. The function
// cannot name the portal's client, which needs the user pool first, so it adds
// aud for every client; GenU itself checks id tokens, which already have it.
const ADD_ACCESS_TOKEN_AUDIENCE = `
def handler(event, context):
    client_id = event.get("callerContext", {}).get("clientId")
    if client_id:
        event["response"]["claimsAndScopeOverrideDetails"] = {
            "accessTokenGeneration": {"claimsToAddOrOverride": {"aud": client_id}}
        }
    return event
`;

export interface ConsentPortalProps {
  readonly userPool: UserPool;
  // The identity provider (SAML) users sign in with on the Cognito domain
  readonly identityProviderName: string;
}

export interface AgentIdentityGatewayProps {
  readonly envSuffix: string;
  readonly userPoolId: string;
  readonly userPoolClientId: string;
  // The AgentCore Identity OAuth clients of the services, created by the
  // administrator: GitHub with the GitHub App's client id and secret,
  // Microsoft 365 with the Entra app registration's. At least one is set.
  readonly githubCredentialProviderArn?: string | null;
  readonly microsoft365CredentialProviderArn?: string | null;
}

/**
 * An AgentCore Gateway through which Agent Builder agents use external
 * services as the user (#1882).
 *
 * The gateway takes the user's Cognito id token. For each user it gets the
 * user's own token for the service from AgentCore Identity (OAuth 2.0
 * authorization code grant); a user who has not consented yet gets a link to
 * do so, and the web client completes the consent with
 * CompleteResourceTokenAuth.
 */
export class AgentIdentityGateway extends Construct {
  public readonly gateway: CfnGateway;
  // Set by addConsentPortal: where users connect their services
  public consentPortal?: CfnConsentPortal;
  private readonly props: AgentIdentityGatewayProps;

  constructor(scope: Construct, id: string, props: AgentIdentityGatewayProps) {
    super(scope, id);
    this.props = props;
    const stack = Stack.of(this);

    const role = new Role(this, 'Role', {
      assumedBy: new ServicePrincipal('bedrock-agentcore.amazonaws.com', {
        conditions: {
          StringEquals: { 'aws:SourceAccount': stack.account },
        },
      }),
    });
    role.addToPolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: [
          'bedrock-agentcore:GetWorkloadAccessTokenForJWT',
          'bedrock-agentcore:GetResourceOauth2Token',
        ],
        resources: ['*'],
      })
    );
    role.addToPolicy(this.oauthClientSecretStatement());

    this.gateway = new CfnGateway(this, 'Gateway', {
      name: `genu-agent-identity${props.envSuffix}`
        .toLowerCase()
        .replace(/[^a-z0-9-]/g, '-')
        .slice(0, 48),
      description: 'Agent Builder tools used as the user (GenU)',
      roleArn: role.roleArn,
      protocolType: 'MCP',
      protocolConfiguration: { mcp: { supportedVersions: [MCP_VERSION] } },
      authorizerType: 'CUSTOM_JWT',
      authorizerConfiguration: {
        customJwtAuthorizer: {
          discoveryUrl: `https://cognito-idp.${stack.region}.amazonaws.com/${props.userPoolId}/.well-known/openid-configuration`,
          // The id token names the app client as its audience
          allowedAudience: [props.userPoolClientId],
        },
      },
    });
  }

  /**
   * Lets the grantee complete a user's consent. CompleteResourceTokenAuth
   * reads the OAuth client secret with the caller's credentials to exchange
   * the authorization code for the user's token.
   */
  grantCompleteConsent(grantee: IGrantable): void {
    grantee.grantPrincipal.addToPrincipalPolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ['bedrock-agentcore:CompleteResourceTokenAuth'],
        resources: ['*'],
      })
    );
    grantee.grantPrincipal.addToPrincipalPolicy(
      this.oauthClientSecretStatement()
    );
  }

  // The secrets in which AgentCore Identity keeps the OAuth clients' secrets
  private oauthClientSecretStatement(): PolicyStatement {
    const stack = Stack.of(this);
    return new PolicyStatement({
      effect: Effect.ALLOW,
      actions: ['secretsmanager:GetSecretValue'],
      resources: [
        `arn:${stack.partition}:secretsmanager:${stack.region}:${stack.account}:secret:bedrock-agentcore-identity!default/oauth2/*`,
      ],
      conditions: {
        StringEquals: {
          'aws:ResourceTag/aws:secretsmanager:owningService':
            'bedrock-agentcore-identity',
        },
      },
    });
  }

  /**
   * A consent portal (AgentCore Identity) where users sign in with the
   * organization's identity provider and connect their services. It completes
   * the consent itself, in place of the web client.
   *
   * Needs the Essentials or Plus feature plan of the user pool, for the access
   * token trigger.
   */
  addConsentPortal(props: ConsentPortalProps): CfnConsentPortal {
    const stack = Stack.of(this);
    const { userPool } = props;

    userPool.addTrigger(
      UserPoolOperation.PRE_TOKEN_GENERATION_CONFIG,
      new LambdaFunction(this, 'AccessTokenAudience', {
        runtime: Runtime.PYTHON_3_13,
        handler: 'index.handler',
        code: Code.fromInline(ADD_ACCESS_TOKEN_AUDIENCE),
        description: 'Adds aud to access tokens for the consent portal',
      }),
      LambdaVersion.V2_0
    );

    // The portal signs users in through the Cognito domain with this client.
    // Its callback is set below, once the portal has its URL.
    const client = userPool.addClient('ConsentPortalClient', {
      userPoolClientName: 'consent-portal',
      generateSecret: true,
      authFlows: {},
      oAuth: {
        flows: { authorizationCodeGrant: true },
        scopes: [OAuthScope.OPENID, OAuthScope.EMAIL, OAuthScope.PROFILE],
        callbackUrls: ['https://localhost/callback'],
      },
      supportedIdentityProviders: [
        UserPoolClientIdentityProvider.custom(props.identityProviderName),
      ],
    });
    const discoveryUrl = `https://cognito-idp.${stack.region}.amazonaws.com/${userPool.userPoolId}/.well-known/openid-configuration`;
    const identityProvider = new CfnOAuth2CredentialProvider(
      this,
      'ConsentPortalIdentityProvider',
      {
        name: `genu-consent-idp${this.props.envSuffix}`
          .toLowerCase()
          .replace(/[^a-z0-9-]/g, '-'),
        credentialProviderVendor: 'CustomOauth2',
        oauth2ProviderConfigInput: {
          customOauth2ProviderConfig: {
            oauthDiscovery: { discoveryUrl },
            clientId: client.userPoolClientId,
            clientSecret: client.userPoolClientSecret.unsafeUnwrap(),
          },
        },
      }
    );

    // The gateway also takes the portal's access tokens
    this.gateway.authorizerConfiguration = {
      customJwtAuthorizer: {
        discoveryUrl,
        allowedAudience: [this.props.userPoolClientId, client.userPoolClientId],
      },
    };

    const role = new Role(this, 'ConsentPortalRole', {
      assumedBy: new ServicePrincipal('bedrock-agentcore.amazonaws.com', {
        conditions: {
          StringEquals: { 'aws:SourceAccount': stack.account },
        },
      }),
    });
    role.addToPolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: [
          'bedrock-agentcore:GetGateway',
          'bedrock-agentcore:GetGatewayTarget',
          'bedrock-agentcore:ListGatewayTargets',
        ],
        resources: [this.gateway.attrGatewayArn],
      })
    );
    role.addToPolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: [
          'bedrock-agentcore:GetOauth2CredentialProvider',
          'bedrock-agentcore:ListOauth2CredentialProviders',
        ],
        resources: [
          `arn:${stack.partition}:bedrock-agentcore:${stack.region}:${stack.account}:token-vault/default/oauth2credentialprovider/*`,
          `arn:${stack.partition}:bedrock-agentcore:${stack.region}:${stack.account}:token-vault/default`,
        ],
      })
    );
    role.addToPolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: [
          'bedrock-agentcore:CompleteResourceTokenAuth',
          'bedrock-agentcore:GetResourceOauth2Token',
          'bedrock-agentcore:GetWorkloadAccessTokenForJWT',
        ],
        resources: ['*'],
      })
    );
    role.addToPolicy(this.oauthClientSecretStatement());

    const portal = new CfnConsentPortal(this, 'ConsentPortal', {
      name: `genu-consent${this.props.envSuffix}`
        .toLowerCase()
        .replace(/[^a-z0-9-]/g, '-')
        .slice(0, 50),
      description: 'Where GenU users connect their services for agents',
      executionRoleArn: role.roleArn,
      idpConfig: {
        credentialProviderArn: identityProvider.attrCredentialProviderArn,
        scopes: CONSENT_PORTAL_SCOPES,
        audience: client.userPoolClientId,
      },
      sources: [
        {
          identifier: this.gateway.attrGatewayIdentifier,
          type: 'agentcore-gateway',
        },
      ],
    });
    portal.node.addDependency(role);

    // Register the portal's callback on the client. UpdateUserPoolClient
    // replaces the whole client, so every setting is given again.
    const clientSettings = {
      UserPoolId: userPool.userPoolId,
      ClientId: client.userPoolClientId,
      ClientName: 'consent-portal',
      AllowedOAuthFlows: ['code'],
      AllowedOAuthFlowsUserPoolClient: true,
      AllowedOAuthScopes: CONSENT_PORTAL_SCOPES,
      SupportedIdentityProviders: [props.identityProviderName],
      CallbackURLs: [`${portal.attrPortalUrl}/callback`],
      ExplicitAuthFlows: ['ALLOW_REFRESH_TOKEN_AUTH'],
    };
    new AwsCustomResource(this, 'ConsentPortalCallback', {
      onCreate: {
        service: 'CognitoIdentityServiceProvider',
        action: 'updateUserPoolClient',
        parameters: clientSettings,
        physicalResourceId: PhysicalResourceId.of(client.userPoolClientId),
      },
      onUpdate: {
        service: 'CognitoIdentityServiceProvider',
        action: 'updateUserPoolClient',
        parameters: clientSettings,
        physicalResourceId: PhysicalResourceId.of(client.userPoolClientId),
      },
      policy: AwsCustomResourcePolicy.fromSdkCalls({
        resources: [userPool.userPoolArn],
      }),
      installLatestAwsSdk: false,
    });

    this.consentPortal = portal;
    return portal;
  }

  /**
   * The targets of the services the deployment configured. A user's consent
   * returns to the consent portal when there is one, or to the web client at
   * webUrl.
   */
  addTargets(webUrl: string): CfnGatewayTarget[] {
    return [
      ...(this.props.githubCredentialProviderArn
        ? [this.addGitHubTarget(webUrl, this.props.githubCredentialProviderArn)]
        : []),
      ...(this.props.microsoft365CredentialProviderArn
        ? this.addMicrosoft365Targets(
            webUrl,
            this.props.microsoft365CredentialProviderArn
          )
        : []),
    ];
  }

  private oauthAsUser(providerArn: string, scopes: string[], webUrl: string) {
    return [
      {
        credentialProviderType: 'OAUTH',
        credentialProvider: {
          oauthCredentialProvider: {
            providerArn,
            scopes,
            grantType: 'AUTHORIZATION_CODE',
            defaultReturnUrl: this.consentPortal
              ? `${this.consentPortal.attrPortalUrl}${CONSENT_PORTAL_CONNECT_CALLBACK_PATH}`
              : `${webUrl}${OAUTH_CALLBACK_PATH}`,
          },
        },
      },
    ];
  }

  /**
   * Microsoft 365 (Microsoft Graph), as the user: the operations are given as
   * an OpenAPI schema, and Graph is called with the user's delegated token.
   */
  private addMicrosoft365Targets(
    webUrl: string,
    providerArn: string
  ): CfnGatewayTarget[] {
    const credentials = this.oauthAsUser(
      providerArn,
      MICROSOFT365_SCOPES,
      webUrl
    );
    return [
      new CfnGatewayTarget(this, 'Microsoft365Target', {
        gatewayIdentifier: this.gateway.attrGatewayIdentifier,
        name: 'microsoft365',
        description: 'Microsoft 365 mail and calendar, as the user',
        targetConfiguration: {
          mcp: { openApiSchema: { inlinePayload: MICROSOFT365_OPENAPI } },
        },
        credentialProviderConfigurations: credentials,
      }),
      new CfnGatewayTarget(this, 'Microsoft365DirectoryTarget', {
        gatewayIdentifier: this.gateway.attrGatewayIdentifier,
        name: 'microsoft365directory',
        description: 'People in the Microsoft 365 organization, as the user',
        targetConfiguration: {
          mcp: {
            openApiSchema: { inlinePayload: MICROSOFT365_DIRECTORY_OPENAPI },
          },
        },
        credentialProviderConfigurations: credentials,
      }),
      new CfnGatewayTarget(this, 'Microsoft365TeamsTarget', {
        gatewayIdentifier: this.gateway.attrGatewayIdentifier,
        name: 'microsoft365teams',
        description: 'Microsoft Teams chats, as the user',
        targetConfiguration: {
          mcp: {
            openApiSchema: { inlinePayload: MICROSOFT365_TEAMS_OPENAPI },
          },
        },
        credentialProviderConfigurations: credentials,
      }),
      new CfnGatewayTarget(this, 'Microsoft365FilesTarget', {
        gatewayIdentifier: this.gateway.attrGatewayIdentifier,
        name: 'microsoft365files',
        description: 'SharePoint and OneDrive files, as the user',
        targetConfiguration: {
          mcp: {
            openApiSchema: { inlinePayload: MICROSOFT365_FILES_OPENAPI },
          },
        },
        credentialProviderConfigurations: credentials,
      }),
      new CfnGatewayTarget(this, 'Microsoft365MeetingsTarget', {
        gatewayIdentifier: this.gateway.attrGatewayIdentifier,
        name: 'microsoft365meetings',
        description: 'Teams meeting transcripts, as the user',
        targetConfiguration: {
          mcp: {
            openApiSchema: { inlinePayload: MICROSOFT365_MEETINGS_OPENAPI },
          },
        },
        credentialProviderConfigurations: credentials,
      }),
      new CfnGatewayTarget(this, 'Microsoft365MailTarget', {
        gatewayIdentifier: this.gateway.attrGatewayIdentifier,
        name: 'microsoft365mail',
        description: 'Search of Microsoft 365 mail, as the user',
        targetConfiguration: {
          mcp: {
            openApiSchema: { inlinePayload: MICROSOFT365_MAIL_OPENAPI },
          },
        },
        credentialProviderConfigurations: credentials,
      }),
      new CfnGatewayTarget(this, 'Microsoft365PlannerTarget', {
        gatewayIdentifier: this.gateway.attrGatewayIdentifier,
        name: 'microsoft365planner',
        description: 'Microsoft Planner tasks, as the user',
        targetConfiguration: {
          mcp: {
            openApiSchema: { inlinePayload: MICROSOFT365_PLANNER_OPENAPI },
          },
        },
        credentialProviderConfigurations: credentials,
      }),
    ];
  }

  /** The GitHub target (its read-only MCP tools) */
  private addGitHubTarget(
    webUrl: string,
    providerArn: string
  ): CfnGatewayTarget {
    return new CfnGatewayTarget(this, 'GitHubTarget', {
      gatewayIdentifier: this.gateway.attrGatewayIdentifier,
      name: 'github',
      description: 'GitHub, as the user',
      targetConfiguration: {
        mcp: {
          mcpServer: {
            endpoint: GITHUB_MCP_ENDPOINT,
            mcpToolSchema: { inlinePayload: GITHUB_TOOLS },
          },
        },
      },
      credentialProviderConfigurations: this.oauthAsUser(
        providerArn,
        [],
        webUrl
      ),
    });
  }
}
