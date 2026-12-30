/**
 * What fnloom Pro and fnloom Enterprise add, in one list: each feature's name, a line on what it does, its edition,
 * whether it is out yet, where the app shows it while it is missing (`place`), and what makes it real (`real`). Edit
 * this file to change the words, the links or where a feature shows.
 *
 * A feature is missing until an extension brings it: a People tab, an admin page or a Settings section with the id
 * `real` names (the same ids the fnloom Enterprise extension registers, so the placeholder and the real page share
 * the slot), or a capability that is on. An extension's page that needs a capability that is off isn't registered, so
 * its placeholder still shows.
 */
import type { SourceKind } from '@fnloom/core';
import type { AdminGroupId } from '../admin/logic/nav.ts';
import type { IconName } from '../ui/index.ts';

export type Edition = 'pro' | 'enterprise';
export type FeatureStatus = 'available' | 'coming';

/** An edition: its name, where to buy it, the link's words, and a line about who it is for. */
export interface EditionInfo {
  readonly name: string;
  readonly link: string;
  readonly action: string;
  readonly line: string;
}

export const EDITIONS: Readonly<Record<Edition, EditionInfo>> = {
  pro: {
    name: 'fnloom Pro',
    link: 'https://fnloom.com/pro',
    action: 'Get fnloom Pro',
    line: 'For small teams on one hub: up to 10 people, $99 once with a year of updates.',
  },
  enterprise: {
    name: 'fnloom Enterprise',
    link: 'https://fnloom.com/enterprise',
    action: 'See fnloom Enterprise',
    line: 'For companies: single sign-on, your own database and cluster, and more than 10 people.',
  },
};

/** The existing pages a feature can leave a note on. */
export type NotePage = 'budgets' | 'model-calls' | 'mcps' | 'chat-people' | 'context-costs' | 'source-group';

/**
 * Where a missing feature shows:
 * - `people-tab`: a tab on Admin › People, where the real tab would be;
 * - `admin-page`: an entry in an admin nav group, opening its own page (`/admin/pro/<id>`);
 * - `context-tab`: a tab on the Context page (admins);
 * - `note`: a note on an existing page, which can be dismissed;
 * - `source-kinds`: the locked kinds of source in the Sources tab's "Add a source" choices;
 * - `list`: only in the list of what Pro and Enterprise add (Settings › Hub).
 */
export type FeaturePlace =
  | { readonly kind: 'people-tab'; readonly label: string; readonly icon: IconName }
  | { readonly kind: 'admin-page'; readonly label: string; readonly icon: IconName; readonly group: AdminGroupId }
  | { readonly kind: 'context-tab'; readonly label: string; readonly icon: IconName }
  | { readonly kind: 'note'; readonly page: NotePage }
  | { readonly kind: 'source-kinds'; readonly kinds: readonly SourceKind[] }
  | { readonly kind: 'list' };

/** What makes a feature real: any one of these. */
export interface FeatureReal {
  /** An extension's People tab with this id. */
  readonly peopleTab?: string;
  /** An extension's admin page with this id. */
  readonly adminPage?: string;
  /** An extension's Settings section with this id. */
  readonly settingsSection?: string;
  /** An extension's Context page tab of this kind (`addContextTab`). */
  readonly contextTab?: 'contributors';
  /** A capability that is on (any one of these). */
  readonly capabilities?: readonly string[];
  /** A hub for more than this many people. */
  readonly seatsOver?: number;
}

export interface ProFeature {
  /** Unique; part of a placeholder page's address and of a dismissed note's key. */
  readonly id: string;
  readonly name: string;
  /** Its locked page's heading, when it says more than the name. */
  readonly headline?: string;
  /** What it does, in one plain line. */
  readonly does: string;
  readonly edition: Edition;
  readonly status: FeatureStatus;
  readonly icon: IconName;
  readonly place: FeaturePlace;
  readonly real: FeatureReal;
  /** More features its locked page lists with it (by id), those still missing. */
  readonly with?: readonly string[];
}

/** Every feature, Pro first, in the order the list shows them. */
export const FEATURES: readonly ProFeature[] = [
  {
    id: 'people', name: 'People & groups', headline: 'Invite your team', icon: 'users', edition: 'pro', status: 'available',
    does: 'Each person signs in with their own account and keeps their own chats, and groups let you name several people at once.',
    place: { kind: 'people-tab', label: 'People', icon: 'user' },
    real: { peopleTab: 'users', capabilities: ['people.manage'] },
    with: ['sharing', 'budgets', 'usage-reports'],
  },
  {
    id: 'sharing', name: 'Shared chats', headline: 'Share this chat', icon: 'link', edition: 'pro', status: 'available',
    does: 'Share a chat with people on your hub, who can send in it or only read it, and everyone sees it live.',
    place: { kind: 'note', page: 'chat-people' },
    real: { capabilities: ['sharing.people'] },
  },
  {
    id: 'service-accounts', name: 'Service accounts', icon: 'cpu', edition: 'pro', status: 'available',
    does: 'Accounts for scripts and integrations, with their own keys, rules and budgets, that never take a person’s place.',
    place: { kind: 'people-tab', label: 'Service accounts', icon: 'cpu' },
    real: { peopleTab: 'service-accounts', capabilities: ['people.service-accounts'] },
  },
  {
    id: 'model-policy', name: 'Model policy', icon: 'shield', edition: 'pro', status: 'available',
    does: 'Choose which models each person and group may use, and require providers that keep no data.',
    place: { kind: 'admin-page', label: 'Model policy', icon: 'shield', group: 'models' },
    real: { adminPage: 'model-policy', capabilities: ['model.policy'] },
  },
  {
    id: 'audit', name: 'Audit log', icon: 'book-open', edition: 'pro', status: 'available',
    does: 'A record of every sign-in, admin change, Vault use and model call, which you can search and export.',
    place: { kind: 'admin-page', label: 'Audit log', icon: 'book-open', group: 'activity' },
    real: { adminPage: 'audit' },
  },
  {
    id: 'budgets', name: 'Budgets per person and group', icon: 'coins', edition: 'pro', status: 'available',
    does: 'Give each person or group their own spending limit, on top of the hub’s budgets.',
    place: { kind: 'note', page: 'budgets' },
    real: { capabilities: ['people.manage'] },
  },
  {
    id: 'usage-reports', name: 'Usage reports per person and group', icon: 'chart', edition: 'pro', status: 'available',
    does: 'See who used which models and what it cost, by person and by group.',
    place: { kind: 'note', page: 'model-calls' },
    real: { adminPage: 'usage', capabilities: ['usage.metering'] },
  },
  {
    id: 'mcp-sign-in', name: 'Per-person sign-in for MCP', icon: 'key', edition: 'pro', status: 'available',
    does: 'Outside AI apps connect to your MCP endpoints as the person using them, with that person’s rules, instead of one shared secret.',
    place: { kind: 'note', page: 'mcps' },
    real: { capabilities: ['mcp.oauth'] },
  },
  {
    // the Context page's Sources tab (zip, files, a folder on this computer) is built in; Google Drive and Dropbox come
    // with Pro, GitHub, GitLab, SharePoint and Zendesk with Enterprise (`git-sources`)
    id: 'context-sources', name: 'Google Drive and Dropbox sources', icon: 'folder', edition: 'pro', status: 'available',
    does: 'Keep files from Google Drive and Dropbox as context, kept up to date for you as they change.',
    place: { kind: 'source-kinds', kinds: ['google-drive', 'dropbox'] },
    real: { capabilities: ['context.sources'] },
  },
  {
    id: 'contributors', name: 'Contributors', icon: 'users', edition: 'pro', status: 'available',
    does: 'Who adds and edits context in a group, and how good it is: items added and edited, proposals accepted, how long items last, how often they are used, answer feedback and what they cost.',
    place: { kind: 'context-tab', label: 'Contributors', icon: 'users' },
    real: { contextTab: 'contributors' },
  },
  {
    id: 'chargeback', name: 'Chargeback reports', icon: 'coins', edition: 'pro', status: 'available',
    does: 'Charge what context and models cost back to each team, project or department, in reports you can export.',
    place: { kind: 'note', page: 'context-costs' },
    real: { adminPage: 'usage', capabilities: ['usage.metering'] },
  },
  {
    id: 'permission-mirroring', name: 'Sharing that follows the source', icon: 'link', edition: 'pro', status: 'coming',
    does: 'Each file a source brings in is seen by the same people who can see it where it came from. Without it, the source\'s group decides who sees its files.',
    place: { kind: 'note', page: 'source-group' },
    real: { capabilities: ['connectors.sync'] },
  },
  {
    // the `mail` module of fnloom Pro: the Outlook mail and Gmail systems declare `mail.connect`
    id: 'mail', name: 'Email: Gmail and Outlook mail', icon: 'mail-open', edition: 'pro', status: 'available',
    does: 'Search, organize, draft and send email in Gmail and Outlook, with your approval before anything is sent.',
    place: { kind: 'list' },
    real: { capabilities: ['mail.connect'] },
  },
  {
    id: 'git-sources', name: 'GitHub, GitLab, SharePoint and Zendesk sources', icon: 'folder', edition: 'enterprise', status: 'available',
    does: 'Keep files from GitHub and GitLab repositories and SharePoint sites, and Zendesk help center articles and tickets, as context, kept up to date for you as they change.',
    place: { kind: 'source-kinds', kinds: ['github', 'gitlab', 'sharepoint', 'zendesk'] },
    real: { capabilities: ['context.sources-company'] },
  },
  {
    id: 'sso', name: 'Single sign-on', icon: 'key', edition: 'enterprise', status: 'available',
    does: 'People sign in with your company’s identity provider.',
    place: { kind: 'list' },
    real: { capabilities: ['sso.oidc', 'sso.saml'] },
  },
  {
    id: 'directory-sync', name: 'Directory sync', icon: 'users', edition: 'enterprise', status: 'coming',
    does: 'People and groups kept in step with your company directory (SCIM).',
    place: { kind: 'list' },
    real: { capabilities: ['scim.provision'] },
  },
  {
    id: 'audit-forwarding', name: 'Audit log forwarding', icon: 'arrow-up-right', edition: 'enterprise', status: 'available',
    does: 'Send the audit log to your security system as it happens.',
    place: { kind: 'list' },
    real: { capabilities: ['audit.forward'] },
  },
  {
    // what systems record they did (`ctx.audit`), kept in the audit log only with `audit.systems`
    id: 'task-audit', name: 'Task changes in the audit log', icon: 'book-open', edition: 'enterprise', status: 'available',
    does: 'Every task made, changed, moved to another state or linked to another, with who did it, in the audit log you search and export.',
    place: { kind: 'list' },
    real: { capabilities: ['audit.systems'] },
  },
  {
    // the tasks system's `hub` executor target: a task handed to an executor on another fnloom hub
    id: 'remote-executors', name: 'Executors on other hubs', icon: 'server', edition: 'enterprise', status: 'available',
    does: 'Hand tasks to an executor on another fnloom hub, which works them there through its MCP endpoint and answers back.',
    place: { kind: 'list' },
    real: { capabilities: ['executors.remote'] },
  },
  {
    id: 'postgres', name: 'Postgres database', icon: 'database', edition: 'enterprise', status: 'available',
    does: 'Keep the hub’s data on your own Postgres database.',
    place: { kind: 'list' },
    real: { capabilities: ['store.postgres'] },
  },
  {
    // the `telemetry` module: a /metrics endpoint, OTLP push of metrics and traces, logs to Loki, Grafana dashboards
    id: 'monitoring', name: 'Monitoring export', icon: 'chart', edition: 'enterprise', status: 'available',
    does: 'The hub’s metrics, traces of every turn, run and model call, and its logs sent to your monitoring (Prometheus, Grafana, Loki or any OpenTelemetry collector), with ready-made dashboards and alerts.',
    place: { kind: 'list' },
    real: { capabilities: ['telemetry.export'] },
  },
  {
    id: 'kubernetes', name: 'Kubernetes', icon: 'server', edition: 'enterprise', status: 'coming',
    does: 'Container images and a Helm chart to run the hub in your own cluster.',
    place: { kind: 'list' },
    real: { capabilities: ['deploy.cluster'] },
  },
  {
    id: 'autoscaled-workers', name: 'Autoscaled workers', icon: 'server', edition: 'enterprise', status: 'available',
    does: 'Worker pools in your cluster, CPU and GPU, that grow and shrink with the work waiting, so heavy work never slows the hub.',
    place: { kind: 'list' },
    real: { capabilities: ['workers.autoscale'] },
  },
  {
    id: 'private-marketplace', name: 'Private marketplace', icon: 'grid', edition: 'enterprise', status: 'available',
    does: 'Your company’s own catalog of approved systems, fns and context, with review, versions and signing.',
    place: { kind: 'list' },
    real: { capabilities: ['marketplace.private'] },
  },
  {
    id: 'update-policy', name: 'Update policy', icon: 'refresh', edition: 'enterprise', status: 'available',
    does: 'Control fnloom updates: the versions allowed, maintenance windows, rings, approval of a dry run first, and an internal mirror.',
    place: { kind: 'list' },
    real: { capabilities: ['updates.policy'] },
  },
  {
    id: 'support-bundle', name: 'Support bundle', icon: 'download', edition: 'enterprise', status: 'available',
    does: 'One download for fnloom support, with every secret removed.',
    place: { kind: 'list' },
    real: { settingsSection: 'enterprise-support', capabilities: ['support.bundle'] },
  },
  {
    id: 'more-people', name: 'More than 10 people', icon: 'users', edition: 'enterprise', status: 'available',
    does: 'As many people on the hub as your company needs.',
    place: { kind: 'list' },
    real: { seatsOver: 10 },
  },
];
