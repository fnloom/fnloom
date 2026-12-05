/**
 * Admin › Models › Pools: the model pools in words (each instance's state, work and where it runs, the roles a pool
 * serves) and the list itself.
 */
import type { ModelPoolView, ModelRoleView } from '@fnloom/core';
import { mount } from '@vue/test-utils';
import { describe, expect, it } from 'vitest';
import { memberState, memberWhere, memberWork, poolRoles, poolText, poolTrouble, shortVersion } from '../logic/pools.ts';
import ModelPools from './ModelPools.vue';

const NOW = 1_000_000;

const POOL: ModelPoolView = {
  pool: 'ollama/qwen3:8b', system: 'ollama', model: 'qwen3:8b', name: 'Qwen3 8B', version: 'sha256:abcdef1234567890',
  members: [
    { provider: 'ollama/desk', instance: 'desk', about: 'Ollama on this machine', state: 'up', inFlight: 2, done: 14, failed: 0, latency: 1_250 },
    { provider: 'ollama/gpu', instance: 'gpu', state: 'down', inFlight: 0, done: 3, failed: 2, latency: 400, until: NOW + 8_000, lastError: 'ollama is not connected' },
  ],
};

const ROLES: ModelRoleView[] = [
  { role: 'chat', from: 'setting', choice: { role: 'chat', model: { model: 'qwen3:8b' } }, resolved: { model: 'qwen3:8b', provider: 'ollama/gpu' } },
  { role: 'decide', from: 'env', choice: { role: 'decide', model: { model: 'other' }, threshold: 0.5 }, resolved: { model: 'other', provider: 'openrouter' } },
  { role: 'transcribe', from: 'none' },
];

describe('model pools in words', () => {
  it('says where each instance is, what it did and where it runs', () => {
    const [desk, gpu] = POOL.members;
    if (desk === undefined || gpu === undefined) throw new Error('no members');
    expect(memberState(desk, NOW)).toBe('Taking calls');
    expect(memberState(gpu, NOW)).toBe('Left out after a failure, tried again in 8 s');
    expect(memberState({ state: 'down', until: NOW + 300_000 }, NOW)).toBe('Left out after a failure, tried again in 5 min');
    expect(memberState({ state: 'probing' }, NOW)).toBe('Being tried again with one call');
    expect(memberWork(desk)).toBe('2 running · 14 answered · 1.3 s a call');
    expect(memberWork(gpu)).toBe('0 running · 3 answered · 400 ms a call · 2 failed');
    expect(memberWhere(desk)).toBe('Instance desk · Ollama on this machine');
    expect(memberWhere({})).toBe('');
  });

  it('sums a pool up, flags one with an instance left out, and names the roles it serves', () => {
    expect(poolText(POOL)).toBe('2 instances, 1 left out · 2 running · build abcdef12');
    expect(shortVersion('plain')).toBe('plain');
    expect(poolTrouble(POOL)).toBe(true);
    expect(poolTrouble({ ...POOL, members: POOL.members.map((m) => ({ ...m, state: 'up' as const })) })).toBe(false);
    expect(poolRoles(POOL, ROLES)).toEqual(['Chat']);
  });
});

describe('the pools list', () => {
  it('lists each pool with its instances, their state and the roles using it', () => {
    const view = mount(ModelPools, { props: { pools: [POOL], roles: ROLES, now: NOW } });
    const pool = view.get('[data-testid="model-pool-ollama/qwen3:8b"]');
    expect(pool.text()).toContain('Qwen3 8B');
    expect(pool.text()).toContain('Instance left out');
    expect(pool.text()).toContain('Chat');
    const gpu = view.get('[data-testid="pool-member-ollama/gpu"]');
    expect(gpu.attributes('data-state')).toBe('down');
    expect(gpu.text()).toContain('tried again in 8 s');
    expect(gpu.text()).toContain('Last failure: ollama is not connected');
    expect(view.get('[data-testid="pool-member-ollama/desk"]').text()).toContain('Instance desk');
    expect(view.find('[data-testid=model-pools-empty]').exists()).toBe(false);
  });

  it('says how a pool comes about when there is none', () => {
    const view = mount(ModelPools, { props: { pools: [], roles: [], now: NOW } });
    expect(view.get('[data-testid=model-pools-empty]').text()).toContain('Connect another instance');
  });
});
