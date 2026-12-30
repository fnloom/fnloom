/**
 * Every place the web API (and so the hub fns that run the same operations) and the system link take an actor's id,
 * and how each keeps to one person on a hub without the people capabilities. The census fails when an endpoint gains
 * or loses an actor field, so a new one is reviewed here before it ships. Each "gated" row names where the refusal is
 * and the test that proves it.
 */
import { hubLinkSpec, hubWebSpec } from '@fnloom/core';
import { describe, expect, it } from 'vitest';
import { actorPaths } from './actor-fields.ts';

/** The web endpoints that name an actor, each path, and how a one-person hub keeps to its owner there. */
const WEB: Readonly<Record<string, { readonly paths: readonly string[]; readonly gate: string }>> = {
  setBudget: { paths: ['.target.group', '.target.user'], gate: 'admin-ops set_budget: onlyOwn (web.test "signs only its owner in…")' },
  setPriority: { paths: ['.target.group', '.target.user'], gate: 'admin-ops set_priority: onlyOwn' },
  setPolicy: { paths: ['.decision.approver.actor', '.decision.approver.group', '.subject.actor', '.subject.group'], gate: 'admin-ops set_policy: onlyOwn' },
  setActorSetting: { paths: ['.actor'], gate: 'admin-ops set_actor_setting: onlyOwn' },
  resolveLimits: { paths: ['.user'], gate: 'admin slice resolveLimits: onlyOwn' },
  addContextGroup: { paths: ['.add.with[]', '.manage.with[]', '.view.with[]'], gate: 'context owners addGroup: onlyOwn with sharing' },
  updateContextGroup: { paths: ['.add.with[]', '.manage.with[]', '.owner', '.view.with[]'], gate: 'context owners updateGroup: onlyOwn' },
  setContextOwner: { paths: ['.owner'], gate: 'context owners setOwner and persist: onlyOwn (owners.test)' },
  decideProposals: { paths: ['.edits[].patch.owner'], gate: 'context owners persist: a decided owner keeps to onlyOwn' },
  createMcp: { paths: ['.user'], gate: 'mcp registry: onlyOwn; the runner runs nothing for a kept person (mcp.test)' },
  updateMcp: { paths: ['.user'], gate: 'mcp registry: onlyOwn (mcp.test)' },
  setAccess: { paths: ['.sharing.with[]'], gate: 'access #write: onlyOwn with sharing (access service.test)' },
  updateConnection: { paths: ['.share.with[]'], gate: 'connections update: onlyOwn with sharing' },
  saveRecord: { paths: ['.owner'], gate: 'data save: onlyOwn' },
  llmFnTry: { paths: ['.share.with[]'], gate: 'a dry run: nothing is stored, sharing included' },
  llmFnSave: { paths: ['.share.with[]'], gate: 'saved through access own → #write: onlyOwn with sharing' },
  vaultSet: { paths: ['.target.group'], gate: 'vault set: onlyOwn' },
  vaultClear: { paths: ['.target.group'], gate: 'vault clear: onlyOwn' },
  vaultShare: { paths: ['.change.with[]', '.see.with[]', '.use.with[]'], gate: 'vault share: onlyOwn with sharing' },
  vaultReveal: { paths: ['.target.group'], gate: 'vault reveal: onlyOwn' },
  shareSession: { paths: ['.user'], gate: 'chat slice shareSession: onlyOwn with sharing (enterprise people/shared-chats.test)' },
  traceContext: { paths: ['.asPerson'], gate: 'context trace: only an admin tests as another person' },
  setModelVisibility: { paths: ['.value.except[]'], gate: 'model-visibility slice: adminOnly; who sees model names, never who is acting (api/web/model-visibility.test "refuses a member setting it")' },
  setChatSettingsPolicy: { paths: ['.value.actors[].actor'], gate: 'chat-policy slice: adminOnly; whose chat settings a rule defaults, locks or hides, never who is acting (api/web/chat-policy.test "…only admins set them")' },
  setNotifyMeSettings: { paths: ['.value.groups[]'], gate: 'inbox slice: adminOnly; the groups only narrow which of a chat\'s own people a notice may reach, never who is acting (chat/notify-me.test "…outside the admin\'s groups")' },
  toolUsage: { paths: ['.person'], gate: 'spending slice: adminOnly; a filter on whose calls are counted, never who is acting' },
  eventLog: { paths: ['.actor'], gate: 'hub events slice: a filter on who caused an event; every event is judged by the asker\'s audience (events/admin.ts log)' },
  eventSearch: { paths: ['.actor'], gate: 'hub events slice: a filter on who caused an event; every hit is judged by the asker\'s audience (events/search.ts, search.test "keeps to what the asker may see")' },
  setEventSettings: { paths: ['.settings.listeners[]'], gate: 'hub events slice: adminOnly; the groups only narrow who may listen, never who is acting' },
  setEventsSettings: { paths: ['.value.hooks.who[]', '.value.webhooks.who[]'], gate: 'hub events slice: adminOnly; the groups only narrow who may make hooks and webhook endpoints, never who is acting' },
  webhookCreate: { paths: ['.owner'], gate: 'events/webhooks create: onlyOwn; only an admin makes an endpoint for someone else, a person who is there and on (webhooks.test)' },
};

/** The system link's endpoints that name an actor (a connected system asks). */
const LINK: Readonly<Record<string, { readonly paths: readonly string[]; readonly gate: string }>> = {
  manifest: { paths: ['.types[].audience.with[]'], gate: 'a type\'s audience a system declares: it only narrows who sees the type, never lets anyone in' },
  patch: { paths: ['.upsert.types[].audience.with[]'], gate: 'as manifest' },
  shareFn: { paths: ['.share.with[]'], gate: 'access give → #write: onlyOwn with sharing' },
  propose: { paths: ['.for'], gate: 'runs propose: waits for that person\'s approval, about their own run or record; a kept person never signs in to give it' },
  saveRecord: { paths: ['.owner'], gate: 'data save: onlyOwn' },
  recordsSave: { paths: ['.items[].owner'], gate: 'data batch save: each item through data save (onlyOwn), as its single saveRecord would be' },
  notifyPeople: { paths: ['.to[]', '.within[]'], gate: 'owner-runs notifyPeople: whom a notice reaches, never who acts; `within` only narrows, the audience must be the system\'s own type and each person must see it, and a person a one-person hub keeps is skipped (owner-runs.test "never tells a person a hub for one person keeps…", "keeps to the people within…")' },
  systemAudit: { paths: ['.entry.actor'], gate: 'system-audit: whom the system says it acted for, kept in the audit entry beside its real caller (the run\'s person, else the system\'s own actor); a label in the log, never who acts or who reads it (system-audit.test "publishes system.audit…")' },
  mcpConnect: { paths: ['.person'], gate: 'mcp tokens mint: refused unless it is the MCP\'s own person, whom every call runs as; it never picks who acts (mcp.test "give the Claude system its MCPs…")' },
};

/** Every endpoint of a spec that names an actor, with its paths. */
function census(endpoints: Readonly<Record<string, unknown>>): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const [name, endpoint] of Object.entries(endpoints)) {
    const cfg: unknown = typeof endpoint === 'object' && endpoint !== null ? Reflect.get(endpoint, 'cfg') : undefined;
    const body: unknown = typeof cfg === 'object' && cfg !== null ? Reflect.get(cfg, 'body') : undefined;
    const paths = actorPaths(body);
    if (paths.length > 0) out[name] = paths;
  }
  return out;
}

describe('where an actor is named', () => {
  it('is reviewed for every web endpoint: each keeps to one person on a hub without people.manage', () => {
    expect(census(hubWebSpec.endpoints)).toEqual(Object.fromEntries(Object.entries(WEB).map(([name, row]) => [name, [...row.paths]])));
    for (const row of Object.values(WEB)) expect(row.gate).not.toBe('');
  });

  it('is reviewed for every system link endpoint', () => {
    expect(census(hubLinkSpec.endpoints)).toEqual(Object.fromEntries(Object.entries(LINK).map(([name, row]) => [name, [...row.paths]])));
  });
});
