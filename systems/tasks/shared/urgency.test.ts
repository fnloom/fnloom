/** Urgency: due dates closing in, priority, the critical path, work under way, what waits for it, blocked, age. */
import { describe, expect, it } from 'vitest';
import { dueUrgency, urgency, URGENCY_WEIGHTS } from './urgency.ts';

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 14);

describe('urgency', () => {
  it('weighs a due date fully once it is past, and less the further off it is', () => {
    expect(dueUrgency(NOW - DAY, NOW)).toBe(URGENCY_WEIGHTS.due);
    expect(dueUrgency(NOW + 7 * DAY, NOW)).toBeCloseTo(URGENCY_WEIGHTS.due * 0.6);
    expect(dueUrgency(NOW + 30 * DAY, NOW)).toBeCloseTo(URGENCY_WEIGHTS.due * 0.2);
    expect(dueUrgency(undefined, NOW)).toBe(0);
  });

  it('puts an overdue urgent critical task ahead of a blocked low one', () => {
    const hot = urgency({ state: 'active', priority: 'urgent', due: NOW - DAY, created: NOW, critical: true, dependents: 3 }, NOW);
    const cold = urgency({ state: 'open', priority: 'low', created: NOW, blocked: true }, NOW);
    expect(hot).toBeGreaterThan(cold);
    expect(cold).toBe(-5);
    expect(hot).toBeCloseTo(6 + 12 + 4 + 4 + 2.4);
  });

  it('caps what dependents and age add', () => {
    expect(urgency({ state: 'open', priority: 'none', created: NOW, dependents: 100 }, NOW)).toBe(URGENCY_WEIGHTS.dependentsMax);
    expect(urgency({ state: 'open', priority: 'none', created: NOW - 5 * 365 * DAY }, NOW)).toBe(URGENCY_WEIGHTS.age);
  });
});
