/** Every caller the app uses, grouped by area, made once from the one client. */
import type { ActorId } from '@fnloom/core';
import { adminApi, systemLogEvents, type AdminApi, type SystemLogEvents } from '../admin/api.ts';
import { chatApi, sessionEvents, type ChatApi, type SessionEvents } from '../chat/api.ts';
import { authApi, type AuthApi } from './auth.ts';
import { identityApi, type IdentityApi } from './identity.ts';
import { outsideImagesApi, type OutsideImagesApi } from './outside-images.ts';
import { spendingApi, type SpendingApi } from './spending.ts';
import { modelVisibilityApi, type ModelVisibilityApi } from './model-visibility.ts';
import { limitsApi, type LimitsApi } from './limits.ts';
import { httpsApi, type HttpsApi } from './https.ts';
import { updatesApi, type UpdatesApi } from './updates.ts';
import { backupsApi, type BackupsApi } from './backups.ts';
import { licenseApi, type LicenseApi } from './license.ts';
import { marketplaceApi, type MarketplaceApi } from './marketplace.ts';
import { guideApi, type GuideApi } from './guide.ts';
import type { Connection, Hub } from './client.ts';
import { chatgptPlanApi, type ChatGPTPlanApi } from './chatgpt-plan.ts';
import { notificationsApi, userEvents, type NotificationsApi, type UserEvents } from './notifications.ts';
import { resourceEvents, resourcesApi, type ResourceEvents, type ResourcesApi } from '../resources/api/resources.ts';
import { contextApi, contextEvents, type ContextApi, type ContextEvents } from '../context/api/context.ts';
import { insightApi, traceEvents, type InsightApi, type TraceEvents } from '../context/api/insight.ts';
import { sourceEvents, sourcesApi, type SourceEvents, type SourcesApi } from '../context/sources/api.ts';
import { fnsApi, type FnsApi } from '../fns/api.ts';
import { graphApi, type GraphApi } from '../graph/api/graph.ts';
import { dataApi, type DataApi } from '../data/api.ts';
import { vaultApi, type VaultApi } from '../vault/api.ts';
import { systemPagesApi, type SystemPagesApi } from '../system-pages/api.ts';

/**
 * The app's callers. Spelled out by each area's own type, so the compiler refers to them by name rather than writing
 * every caller's type out in full (which is past what it will serialize).
 */
export interface Api {
  readonly auth: AuthApi;
  readonly identity: IdentityApi;
  /** The admin's setting for markdown images from outside the hub. */
  readonly outsideImages: OutsideImagesApi;
  /** Spending: a person's own, the setting for what people see, and admins' reports. */
  readonly spending: SpendingApi;
  readonly modelVisibility: ModelVisibilityApi;
  /** Limits: the admin's ceilings, changing a limit, asking for more, subagents' views. */
  readonly limits: LimitsApi;
  /** https on the hub's port: its switch, and what a phone needs to use it. */
  readonly https: HttpsApi;
  /** Settings › Updates (admins). */
  readonly updates: UpdatesApi;
  /** Settings › Updates › Backups (admins). */
  readonly backups: BackupsApi;
  /** Settings › License (admins). */
  readonly license: LicenseApi;
  readonly marketplace: MarketplaceApi;
  /** The Setup guide and the tours: what the hub is set up with, and the person's progress. */
  readonly guide: GuideApi;
  readonly notifications: NotificationsApi;
  readonly chatgptPlan: ChatGPTPlanApi;
  readonly userEvents: UserEvents;
  readonly chat: ChatApi;
  readonly sessionEvents: SessionEvents;
  readonly admin: AdminApi;
  readonly systemLogs: SystemLogEvents;
  readonly resources: ResourcesApi;
  readonly resourceEvents: ResourceEvents;
  readonly context: ContextApi;
  readonly insight: InsightApi;
  readonly traceEvents: TraceEvents;
  readonly fns: FnsApi;
  readonly graph: GraphApi;
  /** The data system, widgets' row actions and items' version history (build 8). */
  readonly data: DataApi;
  /** The Vault: named, typed values fns need, and the set form. */
  readonly vault: VaultApi;
  /** The pages live systems add (item 9). */
  readonly pages: SystemPagesApi;
  readonly contextEvents: ContextEvents;
  /** Context sources, and their live changes. */
  readonly sources: SourcesApi;
  readonly sourceEvents: SourceEvents;
  readonly connection: Connection;
}

/**
 * Make the app's callers; `me` is who is signed in (reactive), whose live events the app hears. `tokenless` carries
 * the refresh (`authApi`).
 */
export function createApi(hub: Hub, me: () => ActorId | undefined, tokenless: Hub = hub): Api {
  const events = userEvents(hub, me);
  return {
    auth: authApi(hub, tokenless),
    identity: identityApi(hub),
    outsideImages: outsideImagesApi(hub),
    spending: spendingApi(hub),
    modelVisibility: modelVisibilityApi(hub),
    limits: limitsApi(hub),
    https: httpsApi(hub),
    updates: updatesApi(hub),
    backups: backupsApi(hub),
    license: licenseApi(hub),
    marketplace: marketplaceApi(hub),
    guide: guideApi(hub),
    notifications: notificationsApi(hub),
    chatgptPlan: chatgptPlanApi(hub),
    userEvents: events,
    chat: chatApi(hub),
    sessionEvents: sessionEvents(hub),
    admin: adminApi(hub),
    systemLogs: systemLogEvents(hub),
    resources: resourcesApi(hub),
    resourceEvents: resourceEvents(events),
    context: contextApi(hub),
    insight: insightApi(hub),
    traceEvents: traceEvents(events),
    fns: fnsApi(hub),
    graph: graphApi(hub),
    data: dataApi(hub),
    vault: vaultApi(hub),
    pages: systemPagesApi(hub),
    contextEvents: contextEvents(events),
    sources: sourcesApi(hub),
    sourceEvents: sourceEvents(events),
    connection: hub.connection,
  };
}
