import { ActorId, BudgetId, LlmInteractionId, QualifiedName, SystemPageView, type ModelInfo } from '@fnloom/core';
import { describe, expect, it } from 'vitest';
import { budget, installed, pairing, policy, systemView, T0 } from '../test/fakes.ts';
import { LLM_STATUS_LOOK, llmTimes } from './browsers.ts';
import {
  AWS_AUTH, AWS_AUTH_DEFAULT, budgetBody, budgetDraft, categoryBody, installFields, installSource, policyBody, policyDraft, priorityBody, priorityDraft, providerBody, providerFields, tokenBody, autoPairPart,
} from './forms.ts';
import { budgetAmount, budgetUse, hubWorkLines, periodText, resolvedText, scopeText } from './limits.ts';
import { adminNav, adminNavGroups } from './nav.ts';
import { decisionText, sortPolicies, subjectText, targetText } from './policies.ts';
import { autoPairState, availabilityText, endsText, groupedCode, pendingPairings, sortSystems, systemActions, timeLeft } from './systems.ts';
import { chooserModels, decisionDraft, decisionModelText, decisionOf, loadText, previewParts, searchDecisionOf, searchDecisionText, searchDraft } from './suggestions.ts';

const names: Record<string, string> = { act_eng: 'Engineering', act_ada: 'Ada' };
const nameOf = (id: ActorId): string => names[id] ?? id;

describe('systems', () => {
  it('offers the lifecycle actions that apply now', () => {
    expect([...systemActions(systemView({ installed: installed({ status: 'running' }) }))]).toEqual(['stop', 'restart', 'upgrade', 'reimport', 'remove']);
    expect([...systemActions(systemView({ installed: installed({ status: 'crashed' }), status: 'disconnected' }))]).toEqual(['start', 'upgrade', 'remove']);
    expect([...systemActions(systemView({ installed: installed({ status: 'installing' }), status: 'pairing' }))]).toEqual(['remove']);
    expect([...systemActions(systemView({ status: 'removed' }))]).toEqual([]);
  });

  it('lists what needs the admin first: crashes, pairing, config, offline, then by name', () => {
    const order = sortSystems([
      systemView({ name: 'zeta' }), systemView({ name: 'alpha' }), systemView({ name: 'cfg', status: 'needs-config' }),
      systemView({ name: 'off', status: 'disconnected' }), systemView({ name: 'boom', installed: installed({ status: 'crashed' }) }),
    ]).map((s) => s.name);
    expect(order).toEqual(['boom', 'cfg', 'off', 'alpha', 'zeta']);
  });

  it('keeps pending, unexpired pairings, soonest first, and reads codes and time left plainly', () => {
    const soon = pairing({ expiresAt: T0 + 60_000 });
    const later = pairing({ expiresAt: T0 + 600_000 });
    expect(pendingPairings([later, pairing({ status: 'approved' }), pairing({ expiresAt: T0 - 1 }), soon], T0)).toEqual([soon, later]);
    expect(groupedCode('483912')).toBe('483 912');
    expect(timeLeft(T0 + 90_000, T0)).toBe('2m');
    expect(timeLeft(T0 + 3_900_000, T0)).toBe('1h 5m');
    expect(timeLeft(T0 + 7_200_000, T0)).toBe('2h');
    expect(timeLeft(T0, T0)).toBe('expired');
    expect(availabilityText(true)).toBe('');
    expect(availabilityText({ unavailable: 'system-needs-config', detail: '' })).toBe('Its system needs config');
  });
});

describe('limits', () => {
  it('says where a rule lives, its period and its amount', () => {
    expect(scopeText({ scope: 'hub' }, nameOf)).toBe('Whole hub');
    expect(scopeText({ scope: 'group', group: ActorId.parse('act_eng') }, nameOf)).toBe('Group: Engineering');
    expect(scopeText({ scope: 'fn', fn: 'fs/read_file' }, nameOf)).toBe('Fn: Read file');
    expect(periodText({ window: 86_400_000 })).toBe('per day');
    expect(periodText({ window: 7_200_000 })).toBe('per 2h 00m');
    expect(periodText('per-turn')).toBe('per message');
    expect(budgetAmount(budget({ maxTokens: 50_000 }))).toBe('$5.00 per day · 50,000 tokens');
  });

  it('reads the hub’s own spend as a total and a line per purpose, a purpose with nothing today at $0', () => {
    const lines = hubWorkLines({ day: [{ purpose: 'dictation', cost: 0.02, calls: 1 }], month: [{ purpose: 'index', cost: 0.3, calls: 12 }, { purpose: 'dictation', cost: 0.05, calls: 4 }, { purpose: 'mine', cost: 0.01, calls: 1 }] });
    expect(lines.map((l) => l.title)).toEqual(['All hub work', 'Indexing', 'Dictation', 'mine']);
    expect(lines[0]?.detail).toBe('$0.02 today (1 call) · $0.36 in 30 days (17 calls)');
    expect(lines[1]?.detail).toBe('$0 today (0 calls) · $0.30 in 30 days (12 calls)');
    expect(scopeText({ scope: 'work' }, nameOf)).toContain('Hub work');
  });

  it('warms the meter as a budget runs out', () => {
    expect(budgetUse({ spent: 1, maxCost: 4 })).toEqual({ fraction: 0.25, tone: 'ok' });
    expect(budgetUse({ spent: 3.5, maxCost: 4 }).tone).toBe('warn');
    expect(budgetUse({ spent: 9, maxCost: 4 })).toEqual({ fraction: 1, tone: 'danger' });
    expect(budgetUse({ spent: 0, maxCost: 0 }).fraction).toBe(1);
  });

  it('explains resolved limits and finds the tightest budget', () => {
    const tight = BudgetId.parse('bgt_tight');
    const text = resolvedText({
      priority: 'normal', priorityFrom: { default: 'group', cappedBy: 'hub' }, turn: { cost: 0.5, time: 60_000 },
      budgets: [{ rule: BudgetId.parse('bgt_hub'), scope: { scope: 'hub' }, remaining: 4 }, { rule: tight, scope: { scope: 'hub' }, remaining: 1 }], limitedBy: tight,
    });
    expect(text.priority).toBe('Normal, from the group default, capped by the hub.');
    expect(text.turn).toBe('Each message may spend up to $0.50 and run for 1m 00s.');
    expect(text.tightest).toBe(1);
  });
});

describe('policies', () => {
  it('reads who, which fns and what as plain words', () => {
    expect(subjectText({ everyone: true }, nameOf)).toBe('Everyone');
    expect(subjectText({ group: ActorId.parse('act_eng') }, nameOf)).toBe('Group Engineering');
    expect(subjectText({ kind: 'agent' }, nameOf)).toBe('All agents');
    expect(targetText({ fn: 'fs/*', tags: ['write'] })).toBe('fs/*, tagged write');
    expect(targetText({ fn: 'fs/read_file' })).toBe('Read file');
    expect(targetText({})).toBe('any fn');
    expect(decisionText({ effect: 'ask', approver: { by: 'group', group: ActorId.parse('act_eng'), quorum: 2 } }, nameOf)).toEqual({ word: 'Ask', detail: 'asks group Engineering (2 needed)', tone: 'warn' });
    expect(decisionText({ effect: 'deny', reason: 'No.' }, nameOf).tone).toBe('danger');
  });

  it('weighs higher ranks first, then deny before ask before allow', () => {
    const allow = policy({ id: 'pol_a', priority: 5, decision: { effect: 'allow' } });
    const deny = policy({ id: 'pol_d', priority: 5, decision: { effect: 'deny', reason: 'x' } });
    const top = policy({ id: 'pol_t', priority: 9 });
    expect(sortPolicies([allow, deny, top]).map((p) => p.id)).toEqual(['pol_t', 'pol_d', 'pol_a']);
  });
});

describe('forms', () => {
  it('turns a budget draft into the body setBudget takes, and back', () => {
    const draft = { ...budgetDraft(), scope: { level: 'group' as const, target: 'act_eng' }, maxCost: '2.5', maxTokens: '1000', share: 'each' as const };
    const checked = budgetBody(draft);
    expect(checked).toEqual({ ok: true, value: { target: { scope: 'group', group: 'act_eng' }, period: { window: 86_400_000 }, maxCost: 2.5, maxTokens: 1000, share: 'each', onLimit: 'refuse' } });
    expect(budgetBody({ ...draft, maxCost: '' })).toMatchObject({ ok: false, problems: { maxCost: 'Required.' } });
    const blank = budgetBody({ ...draft, scope: { level: 'group', target: '' } });
    expect(!blank.ok && typeof blank.problems.target).toBe('string');
    const perTurn = budgetBody({ ...budgetDraft(), period: 'per-turn', maxCost: '1', maxTime: '90' });
    expect(perTurn.ok && perTurn.value.maxTime).toBe(90_000);
    expect(budgetDraft(budget({ target: { scope: 'user', user: 'act_ada' }, maxTime: 30_000, period: 'per-turn' }))).toMatchObject({ scope: { level: 'user', target: 'act_ada' }, period: 'per-turn', maxTime: '30' });
  });

  it('asks a priority rule for a default or a ceiling', () => {
    expect(priorityBody(priorityDraft())).toEqual({ ok: false, problems: { default: 'Set a default, a ceiling, or both.' } });
    expect(priorityBody({ ...priorityDraft(), max: 'normal' })).toEqual({ ok: true, value: { target: { scope: 'hub' }, max: 'normal' } });
  });

  it('builds a policy from its draft and round-trips one', () => {
    const made = policyBody({ ...policyDraft(), description: 'Writes ask', subject: 'group', subjectValue: 'act_eng', fn: 'fs/*', tags: ['write', 'delete'], effect: 'ask', approver: 'group', approverValue: 'act_eng', quorum: '2', priority: '3' });
    expect(made).toEqual({ ok: true, value: {
      description: 'Writes ask', subject: { group: 'act_eng' }, target: { fn: 'fs/*', tags: ['write', 'delete'] },
      decision: { effect: 'ask', approver: { by: 'group', group: 'act_eng', quorum: 2 } }, priority: 3,
    } });
    expect(policyBody({ ...policyDraft(), description: 'x', effect: 'deny' })).toEqual({ ok: false, problems: { decision: 'Say why, for the people it stops.' } });
    expect(policyBody(policyDraft())).toEqual({ ok: false, problems: { description: 'Required.' } });
    const existing = policy();
    const again = policyBody(policyDraft(existing));
    expect(again.ok && again.value).toEqual({ description: existing.description, subject: existing.subject, target: existing.target, decision: existing.decision, priority: existing.priority });
  });

  it('needs a category name and at least one model', () => {
    expect(categoryBody({ name: ' ', description: '', models: ['m'] })).toEqual({ ok: false, problems: { name: 'Required.' } });
    expect(categoryBody({ name: 'fast', description: '', models: [] })).toEqual({ ok: false, problems: { models: 'Add at least one model.' } });
    expect(categoryBody({ name: 'fast', description: 'd', models: ['m'] })).toEqual({ ok: true, value: { name: 'fast', description: 'd', models: ['m'] } });
  });

  it('takes provider fields from the input schema, secrets hidden', () => {
    expect(providerFields('openai').map((f) => [f.name, f.secret, f.required])).toEqual([['apiKey', true, true], ['baseURL', false, false], ['zdrAccount', false, false]]);
    expect(providerBody('openrouter', {})).toEqual({ ok: false, problems: { apiKey: 'Required.' } });
    expect(providerBody('openai', { apiKey: 'sk', baseURL: 'nope' })).toEqual({ ok: false, problems: { baseURL: 'Enter a web address.' } });
    expect(providerBody('openai', { apiKey: ' sk ', baseURL: '' })).toEqual({ ok: true, value: { provider: 'openai', apiKey: 'sk' } });
    // the zero-data-retention arrangement is a switch: on is true, off leaves it out
    expect(providerBody('anthropic', { apiKey: 'sk', zdrAccount: 'true' })).toEqual({ ok: true, value: { provider: 'anthropic', apiKey: 'sk', zdrAccount: true } });
    expect(providerBody('anthropic', { apiKey: 'sk', zdrAccount: '' })).toEqual({ ok: true, value: { provider: 'anthropic', apiKey: 'sk' } });
    expect(providerFields('openrouter').map((f) => f.name)).toEqual(['apiKey']);
  });

  it('reads an Ollama window as a number and its decision models as a list (the admin flag when /api/show lists no capabilities)', () => {
    expect(providerFields('ollama').map((f) => f.name)).toEqual(['baseURL', 'contextWindow', 'decisionModels']);
    expect(providerBody('ollama', { contextWindow: ' 8192 ', decisionModels: ' qwen3-systemone, judge ,\nother ' })).toEqual({
      ok: true, value: { provider: 'ollama', baseURL: 'http://127.0.0.1:11434', contextWindow: 8_192, decisionModels: ['qwen3-systemone', 'judge', 'other'] },
    });
    expect(providerBody('ollama', { decisionModels: ' , ' })).toMatchObject({ ok: true, value: { provider: 'ollama' } });
    expect(providerBody('ollama', { contextWindow: '12' })).toEqual({ ok: false, problems: { contextWindow: 'At least 256.' } });
  });

  it('shows the AWS sign-in chosen and gathers its fields under auth', () => {
    expect(providerFields('aws', 'keys').map((f) => [f.name, f.secret, f.required])).toEqual([
      ['region', false, true], ['accessKeyId', false, true], ['secretAccessKey', true, true], ['sessionToken', true, false], ['profilePrefix', false, false], ['zdrAccount', false, false],
    ]);
    expect(providerFields('aws', 'apiKey').map((f) => f.name)).toEqual(['region', 'apiKey', 'profilePrefix', 'zdrAccount']);
    expect(providerBody('aws', { region: 'us-east-1' }, 'apiKey')).toEqual({ ok: false, problems: { apiKey: 'Required.' } });
    expect(providerBody('aws', { accessKeyId: 'AKIA' }, 'keys')).toEqual({ ok: false, problems: { region: 'Required.', secretAccessKey: 'Required.' } });
    expect(providerBody('aws', { region: ' eu-west-1 ', apiKey: 'bedrock-key', accessKeyId: 'ignored' }, 'apiKey')).toEqual({
      ok: true, value: { provider: 'aws', region: 'eu-west-1', auth: { kind: 'apiKey', apiKey: 'bedrock-key' } },
    });
  });

  it('signs Bedrock in with the machine’s own AWS login by default, which needs only the region', () => {
    expect(AWS_AUTH_DEFAULT).toBe('environment');
    expect(AWS_AUTH[0].value).toBe('environment');
    expect(providerFields('aws', 'environment').map((f) => [f.name, f.required])).toEqual([['region', true], ['profilePrefix', false], ['zdrAccount', false]]);
    expect(providerBody('aws', {}, 'environment')).toEqual({ ok: false, problems: { region: 'Required.' } });
    expect(providerBody('aws', { region: 'us-east-1', accessKeyId: 'left over' }, 'environment')).toEqual({ ok: true, value: { provider: 'aws', region: 'us-east-1', auth: { kind: 'environment' } } });
  });

  it('takes install fields from the source schema and needs them all', () => {
    expect(installFields('git')).toEqual(['git', 'ref']);
    expect(installSource({ kind: 'package', fields: {} })).toEqual({ ok: false, problems: { package: 'Required.', version: 'Required.' } });
    expect(installSource({ kind: 'path', fields: { path: ' /opt/notes ' } })).toEqual({ ok: true, value: { path: '/opt/notes' } });
  });

  it('checks a pairing token name', () => {
    expect(tokenBody('', 60_000)).toEqual({ ok: true, value: { expiresIn: 60_000 } });
    expect(tokenBody('notes', 60_000)).toEqual({ ok: true, value: { name: 'notes', expiresIn: 60_000 } });
    expect(tokenBody('Bad Name', 60_000)).toMatchObject({ ok: false, problems: { name: 'Lowercase letters, digits and dashes, starting with a letter.' } });
  });
});

describe('browsers and nav', () => {
  it('times an LLM call', () => {
    expect(llmTimes({ queuedAt: T0, startedAt: T0 + 100, firstTokenAt: T0 + 400, endedAt: T0 + 1_100 }, T0 + 5_000)).toEqual({ firstToken: 300, total: 1_000 });
    expect(llmTimes({ queuedAt: T0 }, T0 + 5_000)).toEqual({});
    expect(LLM_STATUS_LOOK.streaming.live).toBe(true);
    expect(LlmInteractionId.parse('llm_1')).toBe('llm_1');
  });

  it('lists every admin section and marks the current one', () => {
    const entries = adminNav({ name: 'system' }, { systems: 2 });
    expect(entries.map((e) => e.id)).toEqual(['systems', 'fns', 'graph', 'models', 'limits', 'people', 'policies', 'actor-settings', 'chat-settings', 'runs', 'model-calls', 'workers', 'events', 'event-log', 'listeners', 'webhooks', 'event-settings', 'mcps', 'vault']);
    // the resource browser is a top-level page; the admin nav has no entry that only redirects there
    expect(entries.find((e) => e.label === 'Budgets')?.id).toBe('limits');
    // the LLM calls browser and a fn's page sit under their sections
    expect(adminNav({ name: 'llm-calls' }).find((e) => e.active)?.id).toBe('model-calls');
    expect(adminNav({ name: 'fn' }).find((e) => e.active)?.id).toBe('fns');
    // the graph is an admin section of its own, in the Systems group
    expect(adminNav({ name: 'graph' }).find((e) => e.active)?.id).toBe('graph');
    expect(adminNavGroups({ name: 'graph' }).find((g) => g.active)?.entries.map((e) => e.id)).toEqual(['systems', 'graph']);
    expect(entries.find((e) => e.active)?.id).toBe('systems');
    expect(entries[0]?.count).toBe(2);
    expect(adminNav({ name: undefined }).some((e) => e.active)).toBe(false);
  });

  it('groups the admin sections, each once, and opens the group of the current one', () => {
    const groups = adminNavGroups({ name: 'instance' }, { systems: 2 });
    const ids = groups.flatMap((g) => g.entries.map((e) => e.id));
    // People only once an extension adds a People tab: a hub for one person has no People page
    expect([...ids].sort()).toEqual(adminNav({}).map((e) => e.id).filter((id) => id !== 'people').sort());
    expect(groups.map((g) => g.id)).not.toContain('people');
    expect(groups.find((g) => g.active)?.id).toBe('systems');
    expect(groups[0]?.count).toBe(2);
    const opened = adminNavGroups({ name: 'instance' }, {}, [], { entries: [], also: {}, hidden: [] });
    expect(opened.find((g) => g.id === 'people')?.entries.map((e) => e.id)).toEqual(['people']);
  });

  it('puts the live systems\' admin pages in the Systems group, marked on their own page and the paths under it', () => {
    const page = (system: string, segment: string, more: object = {}): SystemPageView => SystemPageView.parse({
      system, segment, title: segment, component: 'Page', area: 'admin', client: { url: `/clients/${system}/index.js`, hash: 'h' }, ...more,
    });
    const pages = [page('mcp', 'servers', { title: 'MCP servers', icon: 'layers' }), page('api', 'services', { title: 'API services', icon: 'no-such-icon' }), page('api', 'detail', { nav: 'hidden' }), page('claude', 'sessions', { area: undefined })];
    const here = { name: 'admin-system-page', params: { system: 'mcp', page: 'servers', path: ['linear', 'tools'] } };
    const systems = adminNavGroups(here, {}, pages).find((g) => g.id === 'systems');
    expect(systems?.entries.map((e) => [e.id, e.label, e.icon])).toEqual([
      ['systems', 'Systems', 'server'], ['graph', 'Graph', 'tree'], ['mcp-servers', 'MCP servers', 'layers'], ['api-services', 'API services', 'layers'],
    ]);
    expect(systems?.active).toBe(true);
    expect(systems?.entries.find((e) => e.active)?.id).toBe('mcp-servers');
    expect(systems?.entries.find((e) => e.id === 'mcp-servers')?.to).toEqual({ name: 'admin-system-page', params: { system: 'mcp', page: 'servers', path: [] } });
    // gone with their system: an empty list leaves only the hub's own sections
    expect(adminNavGroups(here, {}, []).find((g) => g.id === 'systems')?.entries.map((e) => e.id)).toEqual(['systems', 'graph']);
  });
});

describe('build 3 admin forms', () => {
  it('reads the suggestions form (no model, a decision model or an LLM), says the setting in words and splits a try-out', () => {
    const none = decisionDraft(undefined);
    expect(none).toMatchObject({ by: 'none', action: 'suggest', messages: '3', cap: '6', floor: '0.2' });
    expect(decisionOf(none)).toEqual({ ok: true, value: { by: 'none' } });
    expect(decisionModelText(undefined)).toBe('No model: the closest in meaning over the threshold are suggested');
    // an LLM needs its model; a decision model falls back to the Decisions role's
    expect(decisionOf({ ...none, by: 'llm' })).toMatchObject({ ok: false, at: 'model' });
    expect(decisionOf({ ...none, by: 'decision', cap: '99' })).toEqual({ ok: false, problem: 'Most it picks is out of range.', at: 'numbers' });
    const llm = decisionOf({ ...none, by: 'llm', llm: 'gpt-4o-mini', decision: 'judge' });
    if (!llm.ok) { throw new Error(llm.problem); }
    expect(llm.value).toEqual({ by: 'llm', model: { model: { model: 'gpt-4o-mini' } }, messages: 3, candidates: 20, cap: 6, floor: 0.2 });
    expect(decisionDraft({ value: llm.value })).toMatchObject({ by: 'llm', llm: 'gpt-4o-mini', decision: '' });
    expect(decisionModelText({ value: llm.value })).toBe('gpt-4o-mini picks · last 3 messages · up to 6 of 20 above 0.2');
    const role = decisionOf({ ...none, by: 'decision' });
    if (!role.ok) { throw new Error(role.problem); }
    expect(role.value).toEqual({ by: 'decision', messages: 3, candidates: 20, cap: 6, floor: 0.2 });
    expect(decisionModelText({ value: role.value })).toBe('The Decisions role’s model decides · last 3 messages · up to 6 of 20 above 0.2');
    const own = decisionOf({ ...none, by: 'decision', decision: 'judge' });
    expect(own.ok && own.value.by === 'decision' ? own.value.model : undefined).toEqual({ model: { model: 'judge' } });
    // a model chooser may load what it picks; the row says so, and the form reads it back
    const loads = decisionOf({ ...none, by: 'decision', action: 'load' });
    if (!loads.ok) { throw new Error(loads.problem); }
    expect(loads.value).toEqual({ by: 'decision', action: 'load', messages: 3, candidates: 20, cap: 6, floor: 0.2 });
    expect(decisionModelText({ value: loads.value })).toBe('The Decisions role’s model decides and loads · last 3 messages · up to 6 of 20 above 0.2');
    expect(decisionDraft({ value: loads.value }).action).toBe('load');
    // no model only suggests, whatever the form held
    expect(decisionOf({ ...none, action: 'load' })).toEqual({ ok: true, value: { by: 'none' } });
    // each chooser picks among the models able to: decision models, or chat models
    const models = [
      { id: 'judge', provider: 'ollama', name: 'Judge', capabilities: ['decision'] },
      { id: 'gpt-4o-mini', provider: 'openrouter', name: 'Mini', capabilities: ['chat', 'tools'] },
    ] satisfies ModelInfo[];
    expect(chooserModels('decision', models).map((m) => m.id)).toEqual(['judge']);
    expect(chooserModels('llm', models).map((m) => m.id)).toEqual(['gpt-4o-mini']);
    expect(chooserModels('none', models)).toEqual([]);
    // never a model that runs only in provider batches
    expect(chooserModels('llm', [...models, { id: 'gpt-4o-mini:batch', provider: 'openrouter', name: 'Mini (batch)', capabilities: ['chat'], batchOnly: true }]).map((m) => m.id)).toEqual(['gpt-4o-mini']);
    // the search settings: as ranked by default; an LLM needs its model, a decision model falls back to the role's
    const ranked = searchDraft(undefined);
    expect(ranked).toEqual({ by: 'none', action: 'suggest', decision: '', llm: '' });
    expect(searchDecisionOf(ranked)).toEqual({ ok: true, value: { by: 'none' } });
    expect(searchDecisionText(undefined)).toBe('As ranked: every hit is returned');
    expect(searchDecisionOf({ ...ranked, by: 'llm' })).toEqual({ ok: false, problem: 'Pick the LLM that filters the hits.' });
    expect(searchDecisionOf({ ...ranked, by: 'decision' })).toEqual({ ok: true, value: { by: 'decision' } });
    const filtering = searchDecisionOf({ ...ranked, by: 'llm', llm: 'gpt-4o-mini' });
    expect(filtering).toEqual({ ok: true, value: { by: 'llm', model: { model: { model: 'gpt-4o-mini' } } } });
    if (!filtering.ok) { throw new Error(filtering.problem); }
    expect(searchDraft({ value: filtering.value })).toEqual({ by: 'llm', action: 'suggest', decision: '', llm: 'gpt-4o-mini' });
    expect(searchDecisionOf({ ...ranked, by: 'decision', action: 'load' })).toEqual({ ok: true, value: { by: 'decision', action: 'load' } });
    expect(searchDecisionText({ value: { by: 'decision', action: 'load' } })).toBe('The Decisions role’s model keeps the hits that fit what was searched for, and loads the best for the chat model');
    expect(searchDecisionText({ value: { by: 'decision' } })).toBe('The Decisions role’s model keeps the hits that fit what was searched for');
    const parts = previewParts({ by: 'decision', items: [
      { used: true, kind: 'fn', name: QualifiedName.parse('fs/read') },
      { used: false, kind: 'fn', name: QualifiedName.parse('fs/write'), reason: 'declined', note: 'only reads' },
    ] });
    expect(parts.used.map((i) => i.name)).toEqual(['fs/read']);
    expect(parts.left[0]?.why).toContain('only reads');
    expect(parts.loads).toBe(false);
    const loaded = previewParts({ by: 'decision', action: 'load', items: [{ used: true, kind: 'fn', name: QualifiedName.parse('fs/read'), load: 'budget' }] });
    expect(loaded.loads).toBe(true);
    expect(loadText(loaded.used[0] ?? { used: false, kind: 'fn', name: QualifiedName.parse('fs/read'), reason: 'rule' })).toBe('No room to load it, so suggested');
  });

  it('says where an auto pair secret stands and when it ends', () => {
    const now = T0;
    expect(autoPairState({}, now)).toBe('active');
    expect(autoPairState({ expiresAt: now - 1 }, now)).toBe('expired');
    expect(autoPairState({ expiresAt: now + 1, revokedAt: now }, now)).toBe('revoked');
    expect(endsText(undefined, now)).toBe('never ends');
    expect(endsText(now + 78 * 86_400_000, now)).toBe('ends in 78 days');
    expect(endsText(now - 86_400_000, now)).toBe('ended 1 day ago');
    expect(autoPairPart(undefined)).toEqual({});
    expect(autoPairPart({ expiresIn: null })).toEqual({ autoPair: { expiresIn: null } });
  });
});
