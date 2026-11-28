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

/** The path of the web client that completes a user's consent */
export const OAUTH_CALLBACK_PATH = '/oauth/callback';

export interface AgentIdentityGatewayProps {
  readonly envSuffix: string;
  readonly userPoolId: string;
  readonly userPoolClientId: string;
  // The AgentCore Identity OAuth client for GitHub, created by the
  // administrator with the GitHub App's client id and secret
  readonly githubCredentialProviderArn: string;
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

  /** The GitHub target; its consent returns to the web client at webUrl */
  addGitHubTarget(webUrl: string): CfnGatewayTarget {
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
      credentialProviderConfigurations: [
        {
          credentialProviderType: 'OAUTH',
          credentialProvider: {
            oauthCredentialProvider: {
              providerArn: this.props.githubCredentialProviderArn,
              scopes: [],
              grantType: 'AUTHORIZATION_CODE',
              defaultReturnUrl: `${webUrl}${OAUTH_CALLBACK_PATH}`,
            },
          },
        },
      ],
    });
  }
}
