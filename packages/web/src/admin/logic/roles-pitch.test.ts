/** Each model role says what it powers and what it gets you; the Limits tab's rows are searched and paged. */
import { MODEL_ROLES, ModelLimitsView } from '@fnloom/core';
import { describe, expect, it } from 'vitest';
import { LIMITS_PAGE, pageOfLimits, ROLE_PITCH } from './roles.ts';

describe('the roles’ pitch', () => {
  it('says, for every role, what it powers, when it is called, with it, without it, and a good pick', () => {
    for (const role of MODEL_ROLES) {
      const pitch = ROLE_PITCH[role];
      for (const words of [pitch.powers, pitch.calls, pitch.withIt, pitch.without, pitch.pick]) { expect(words.length, role).toBeGreaterThan(10); }
    }
  });

  it('says what the Planning model is called for, how often, what it leans on, and what is used without it', () => {
    const plan = ROLE_PITCH.plan;
    expect(plan.calls).toMatch(/one call per open question/i);
    expect(plan.calls).toMatch(/three at once/);
    expect(plan.withIt).toMatch(/Decisions model/);
    expect(plan.withIt).toMatch(/search by meaning/);
    expect(plan.without).toMatch(/no other model stands in/);
    expect(plan.pick).toMatch(/cheaper/);
  });
});

describe('the Limits tab’s rows', () => {
  const limits = { contextWindow: 128_000, maxOutputTokens: 4_096, reasoningTokens: 0, charsPerToken: 4 };
  const row = (model: string, changed = false): ModelLimitsView => ModelLimitsView.parse({
    model, limits, ratio: 1, sources: { contextWindow: changed ? 'admin' : 'model-info', maxOutputTokens: 'model-info', reasoningTokens: 'default', charsPerToken: 'default' },
  });
  const rows = Array.from({ length: 120 }, (_, i) => row(`maker/model-${String(i)}`, i % 10 === 0));

  it('shows a page at a time, with how many match', () => {
    const first = pageOfLimits(rows, { text: '', changed: false, pages: 1 });
    expect(first.rows).toHaveLength(LIMITS_PAGE);
    expect(first).toMatchObject({ total: 120, all: 120, more: true });
    expect(pageOfLimits(rows, { text: '', changed: false, pages: 3 }).more).toBe(false);
  });

  it('finds by words and keeps to the ones an admin changed', () => {
    expect(pageOfLimits(rows, { text: 'model-11', changed: false, pages: 1 }).rows.map((r) => r.model)).toEqual(['maker/model-11', 'maker/model-110', 'maker/model-111', 'maker/model-112', 'maker/model-113', 'maker/model-114', 'maker/model-115', 'maker/model-116', 'maker/model-117', 'maker/model-118', 'maker/model-119']);
    expect(pageOfLimits(rows, { text: '', changed: true, pages: 1 }).total).toBe(12);
  });
});
