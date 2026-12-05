/**
 * Model pools in words (Admin › Models › Pools): a model served by two or more instances of one system, whose chat
 * calls, decisions and picture descriptions the hub spreads over them and moves to another instance when one fails.
 */
import type { ModelPoolMemberView, ModelPoolView, ModelRoleView } from '@fnloom/core';
import { ROLE_WORDS } from './roles.ts';

/** How long a wait is, in plain words (`in 12 s`, `in 2 min`). */
function inWords(ms: number): string {
  const seconds = Math.max(1, Math.ceil(ms / 1000));
  return seconds < 120 ? `${seconds} s` : `${Math.round(seconds / 60)} min`;
}

/** Where an instance is, in words: taking calls, being tried again, or left out until when. */
export function memberState(member: Pick<ModelPoolMemberView, 'state' | 'until'>, now: number): string {
  if (member.state === 'up') { return 'Taking calls'; }
  if (member.state === 'probing') { return 'Being tried again with one call'; }
  return member.until === undefined ? 'Left out after a failure' : `Left out after a failure, tried again in ${inWords(member.until - now)}`;
}

/** What an instance did: calls running, answered and failed, and how long a call takes there. */
export function memberWork(member: ModelPoolMemberView): string {
  const parts = [`${member.inFlight} running`, `${member.done} answered`];
  if (member.latency !== undefined) { parts.push(member.latency >= 1000 ? `${(member.latency / 1000).toFixed(1)} s a call` : `${member.latency} ms a call`); }
  if (member.failed > 0) { parts.push(`${member.failed} failed`); }
  return parts.join(' · ');
}

/** Where an instance runs: its system instance, and the provider's own words. */
export function memberWhere(member: Pick<ModelPoolMemberView, 'instance' | 'about'>): string {
  return [member.instance === undefined ? undefined : `Instance ${member.instance}`, member.about].filter((part) => part !== undefined && part !== '').join(' · ');
}

/** A pool's line: its instances, how many are left out, and the calls running. */
export function poolText(pool: ModelPoolView): string {
  const out = pool.members.filter((m) => m.state === 'down').length;
  const running = pool.members.reduce((sum, m) => sum + m.inFlight, 0);
  return `${pool.members.length} instances${out > 0 ? `, ${out} left out` : ''} · ${running} running${pool.version === undefined ? '' : ` · build ${shortVersion(pool.version)}`}`;
}

/** A build id short enough to read (`sha256:abcdef…` as `abcdef12`). */
export function shortVersion(version: string): string {
  const bare = version.includes(':') ? version.slice(version.indexOf(':') + 1) : version;
  return bare.slice(0, 8);
}

/** Whether a pool needs a look: an instance is left out. */
export function poolTrouble(pool: ModelPoolView): boolean {
  return pool.members.some((m) => m.state === 'down');
}

/** The roles whose model is the pool's (served by one of its instances), by their labels. */
export function poolRoles(pool: ModelPoolView, roles: readonly ModelRoleView[]): string[] {
  const providers = new Set(pool.members.map((m) => m.provider));
  return roles.flatMap((row) => {
    const resolved = row.resolved !== undefined && 'model' in row.resolved ? row.resolved : undefined;
    return resolved !== undefined && resolved.model === pool.model && providers.has(resolved.provider) ? [ROLE_WORDS[row.role].label] : [];
  });
}
