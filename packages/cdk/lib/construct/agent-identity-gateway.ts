import { Construct } from 'constructs';
import { Stack } from 'aws-cdk-lib';
import { CfnGateway, CfnGatewayTarget } from 'aws-cdk-lib/aws-bedrockagentcore';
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
];

/** The path of the web client that completes a user's consent */
export const OAUTH_CALLBACK_PATH = '/oauth/callback';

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
   * The targets of the services the deployment configured; a user's consent
   * returns to the web client at webUrl.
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
            defaultReturnUrl: `${webUrl}${OAUTH_CALLBACK_PATH}`,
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
