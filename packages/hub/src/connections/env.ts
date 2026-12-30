/**
 * The connections module's tunables, an `@ayepi/env` slice. Durations are milliseconds.
 */
import { env } from '@ayepi/env';
import { z } from 'zod';

/** Connection tunables. */
export const connectionsEnv = env({
  FNLOOM_CONNECT_TIMEOUT: z.number().int().min(500).default(20_000).describe('How long a per-person system has to start, finish or end a connection.'),
  FNLOOM_CONNECT_WINDOW: z.number().int().min(10_000).default(600_000).describe('How long a person has to come back from the provider\'s sign-in before the connect link stops working.'),
  FNLOOM_CONNECT_SERVICE: z.string().default('https://fnloom.com/api/connect')
    .describe('fnloom Connect: the sign-in relay that lets a hub with no public address or OAuth app of its own connect Google, Microsoft, Dropbox, GitHub and GitLab.com. It seals the tokens to a one-time key only this hub holds and keeps nothing after the hub claims them. Used for a provider the hub has no client of its own for. `off` turns it off.'),
  FNLOOM_OAUTH_GOOGLE_CLIENT_ID: z.string().optional().describe('The hub\'s own Google OAuth client id (a Web application client; redirect URI <FNLOOM_URL>/connect/callback). With its secret set, people sign in to Google through it instead of fnloom Connect.'),
  FNLOOM_OAUTH_GOOGLE_CLIENT_SECRET: z.string().optional().describe('The hub\'s own Google OAuth client secret.'),
  FNLOOM_OAUTH_MICROSOFT_CLIENT_ID: z.string().optional().describe('The hub\'s own Microsoft Entra app (client) id (Web platform; redirect URI <FNLOOM_URL>/connect/callback). With its secret set, people sign in to Microsoft through it instead of fnloom Connect.'),
  FNLOOM_OAUTH_MICROSOFT_CLIENT_SECRET: z.string().optional().describe('The hub\'s own Microsoft Entra app\'s client secret.'),
  FNLOOM_OAUTH_MICROSOFT_TENANT: z.string().optional().describe('Who may sign in through the hub\'s own Microsoft app: common (work, school and personal accounts; the default), organizations, consumers, or a tenant id. It must match the account types the app allows.'),
  FNLOOM_OAUTH_DROPBOX_CLIENT_ID: z.string().optional().describe('The hub\'s own Dropbox app key (redirect URI <FNLOOM_URL>/connect/callback). With its secret set, people sign in to Dropbox through it instead of fnloom Connect.'),
  FNLOOM_OAUTH_DROPBOX_CLIENT_SECRET: z.string().optional().describe('The hub\'s own Dropbox app secret.'),
  FNLOOM_OAUTH_GITHUB_CLIENT_ID: z.string().optional().describe('The hub\'s own GitHub OAuth App client id (callback URL <FNLOOM_URL>/connect/callback). With its secret set, people sign in to GitHub through it instead of fnloom Connect.'),
  FNLOOM_OAUTH_GITHUB_CLIENT_SECRET: z.string().optional().describe('The hub\'s own GitHub OAuth App client secret.'),
  FNLOOM_OAUTH_GITHUB_URL: z.url().optional().describe('GitHub Enterprise Server\'s address for the hub\'s own GitHub client (https://github.example.com); absent: github.com.'),
  FNLOOM_OAUTH_GITLAB_CLIENT_ID: z.string().optional().describe('The hub\'s own GitLab application id (redirect URI <FNLOOM_URL>/connect/callback). With its secret set, people sign in to GitLab through it instead of fnloom Connect.'),
  FNLOOM_OAUTH_GITLAB_CLIENT_SECRET: z.string().optional().describe('The hub\'s own GitLab application secret.'),
  FNLOOM_OAUTH_GITLAB_URL: z.url().optional().describe('A self-managed GitLab\'s address for the hub\'s own GitLab client (https://gitlab.example.com); absent: gitlab.com.'),
  FNLOOM_OAUTH_ZENDESK_CLIENT_ID: z.string().optional().describe('The hub\'s own Zendesk OAuth client\'s unique identifier (Admin Center › Apps and integrations › APIs › OAuth clients; redirect URL <FNLOOM_URL>/connect/callback). Used with its secret and FNLOOM_OAUTH_ZENDESK_URL; fnloom Connect never signs in to Zendesk.'),
  FNLOOM_OAUTH_ZENDESK_CLIENT_SECRET: z.string().optional().describe('The hub\'s own Zendesk OAuth client\'s secret.'),
  FNLOOM_OAUTH_ZENDESK_URL: z.url().optional().describe('The company\'s Zendesk address for the hub\'s own Zendesk client (https://example.zendesk.com); required with it.'),
});

/** The parsed connection tunables. */
export type ConnectionsEnv = ReturnType<typeof connectionsEnv.parse>;
