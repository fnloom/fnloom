/**
 * The tasks contract: its limits' defaults, the hub MCP tool selection it offers (a valid rule set that leaves out the
 * setup changes only people make), every fn with an example and a group, the people-only fns hidden from models, and
 * the agents' type and category changes behind an approval.
 */
import { ContributionDecl, HUB_MCP_PRESETS, McpPresetDecl, McpRules } from '@fnloom/core';
import { describe, expect, it } from 'vitest';
import { limitsOf, LIMIT_DEFAULTS, TASKS_MCP, tasks } from './index.ts';

describe('the tasks contract', () => {
  it('fills every limit an admin leaves unset', () => {
    expect(limitsOf({})).toEqual(LIMIT_DEFAULTS);
    expect(limitsOf({ lease: 60_000 }).lease).toBe(60_000);
  });

  it('offers the hub MCP a ready-made tasks selection, without the people-only setup changes', () => {
    const rules = McpRules.parse(TASKS_MCP.rules);
    expect(rules.include.systems).toEqual(['tasks']);
    const left = new Set((rules.exclude.fns ?? []).map((m) => m.fn));
    const byName = new Map(Object.entries(tasks.defs.fns).map(([local, def]) => [`tasks/${local}`, def]));
    expect(left.size).toBe(4);
    for (const name of left) { expect(byName.get(name ?? '')?.visibility, name).toBe('user'); }
  });

  it('offers that selection to Admin › Hub MCP as a ready-made preset', () => {
    const offered = tasks.contributes.filter((c) => c.registry === HUB_MCP_PRESETS);
    expect(offered).toHaveLength(1);
    const entry = ContributionDecl.parse(offered[0]);
    expect(entry.name).toBe(TASKS_MCP.slug);
    expect(entry.label).toBe('Tasks');
    expect(entry.mcp).toEqual(McpPresetDecl.parse(TASKS_MCP));
  });

  it('gives every fn an example and a group; agents\' type and category changes ask first', () => {
    for (const [name, def] of Object.entries(tasks.defs.fns)) {
      expect(def.examples.length, name).toBeGreaterThan(0);
      expect(['tasks', 'setup'], name).toContain(def.group);
    }
    expect(tasks.defs.fns.type_propose.approval).toBeDefined();
    expect(tasks.defs.fns.category_propose.approval).toBeDefined();
    expect(tasks.defs.fns.type_save.visibility).toBe('user');
    expect(tasks.defs.fns.create.approval).toBeUndefined();
  });
});
