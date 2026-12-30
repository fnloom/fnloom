/**
 * Build 2's admin logic and stores: model roles and limits, hub MCP rules and probes, fn metrics, model calls,
 * instances, packages and the pairing page, each on fakes.
 */
import { ActorId, DURATION_BUCKETS, HUB_MCP_PRESETS, HubMcpId, McpSlug, InstanceName, McpSecretId, ModelCallId, PairingId, QualifiedName, SystemName, type McpSelector } from '@fnloom/core';
import { describe, expect, it } from 'vitest';
import { fakeCaller } from '../test/fakes.ts';
import { limitsView, mcpPresetEntry, mcpView, modelCall, roleView } from './test/build2.ts';
import { fakeAdmin, model, pairing, systemView, T0 } from './test/fakes.ts';
import {
  addEntry, claudeGranted, connectSnippets, credentialWords, entryText, freeSlug, granteeWords, otherGrantees, presetInput, presetsOf, readFnMatch, readResourceSelector, removeEntry, selectorSize, slugOf, suggestedSecretLabel,
  withClaude,
} from './logic/mcps.ts';
import { dayBars, failureRate, figures, fixedByModel, niceMax, percentile } from './logic/metrics.ts';
import { callPurpose, callTook, sizeText, unitsText } from './logic/model-calls.ts';
import { hasLanguage, limitsDraft, limitsOf, modelsFor, resolvedText, roleChoiceOf, roleDraft, roleLanguage, roleWorks, streamingText } from './logic/roles.ts';
import { HttpMcpProbe } from './probe.ts';
import { fnDays, fnMetrics } from './test/build2.ts';
import { PairingPageStore } from './state/pairing.ts';
import { isPackageFile } from './state/packages.ts';

const flush = (): Promise<void> => new Promise((resolve) => { setTimeout(resolve, 0); });

describe('model roles', () => {
  it('reads a role into the editor and back, for every engine', () => {
    const browser = roleView('dictate');
    expect(roleDraft(browser)).toEqual({ engine: 'browser', model: '', provider: '', language: '', threshold: '0.5' });
    expect(roleChoiceOf('dictate', roleDraft(browser))).toEqual({ ok: true, value: { role: 'dictate', engine: { engine: 'browser' } } });
    const byModel = roleChoiceOf('dictate', { engine: 'model', model: 'openai/whisper-1', provider: '', language: 'en-GB', threshold: '' });
    expect(byModel).toEqual({ ok: true, value: { role: 'dictate', engine: { engine: 'model', model: { model: 'openai/whisper-1' } }, language: 'en-GB' } });
    if (!byModel.ok) { throw new Error('expected a choice'); }
    expect(roleDraft(roleView('dictate', { choice: byModel.value }))).toEqual({ engine: 'model', model: 'openai/whisper-1', provider: '', language: 'en-GB', threshold: '0.5' });
    expect(roleChoiceOf('transcribe', { engine: 'model', model: ' ', provider: '', language: '', threshold: '' })).toEqual({ ok: false, problem: 'Choose a model.' });
    expect(roleDraft(roleView('transcribe')).model).toBe('openai/whisper-1');
  });

  it('reads the decide role with its threshold, and no language', () => {
    const draft = { engine: 'model' as const, model: 'judge', provider: '', language: 'en', threshold: '0.7' };
    const decide = roleChoiceOf('decide', draft);
    expect(decide).toEqual({ ok: true, value: { role: 'decide', model: { model: 'judge' }, threshold: 0.7 } });
    expect(roleChoiceOf('decide', { ...draft, threshold: '1.5' })).toEqual({ ok: false, problem: 'The threshold is a probability from 0 to 1.' });
    expect(roleChoiceOf('decide', { ...draft, threshold: '' })).toEqual({ ok: false, problem: 'The threshold is a probability from 0 to 1.' });
    if (!decide.ok) { throw new Error('expected a choice'); }
    const view = roleView('decide', { from: 'setting', choice: decide.value, resolved: { model: 'judge', provider: 'ollama' } });
    expect(roleDraft(view)).toEqual({ engine: 'model', model: 'judge', provider: '', language: '', threshold: '0.7' });
    expect(resolvedText(view)).toBe('judge on ollama · yes at 70% or more');
    expect(roleLanguage(view)).toBeUndefined();
    expect(hasLanguage('decide')).toBe(false);
    expect(hasLanguage('transcribe')).toBe(true);
    expect(modelsFor('decide', [model(), model({ id: 'judge', name: 'Judge', capabilities: ['decision'] })]).able.map((m) => m.id)).toEqual(['judge']);
  });

  it('puts models that can do the job first, and says what a role resolves to', () => {
    const hearing = model({ id: 'openai/whisper-1', name: 'Whisper', capabilities: ['hearing'] });
    const chat = model();
    expect(modelsFor('transcribe', [chat, hearing])).toEqual({ able: [hearing], other: [chat] });
    // the image role offers the models that make pictures first, and takes no language
    const painter = model({ id: 'openai/gpt-image-2', name: 'GPT Image', capabilities: ['image'] });
    expect(modelsFor('image', [chat, painter])).toEqual({ able: [painter], other: [chat] });
    // a model that runs only in provider batches is neither able nor other: it can't be picked
    expect(modelsFor('transcribe', [chat, hearing, model({ id: 'openai/whisper-1:batch', name: 'Whisper (batch)', capabilities: ['hearing'], batchOnly: true })])).toEqual({ able: [hearing], other: [chat] });
    expect(hasLanguage('image')).toBe(false);
    expect(resolvedText(roleView('transcribe'))).toBe('openai/whisper-1 on openai');
    expect(resolvedText(roleView('speak'))).toBe('Not set: this job is off.');
    // a hearing role says how its model's text comes back; other roles and models say nothing
    expect(streamingText('dictate', { transcription: 'live' })).toBe('Streams live: the text appears while people speak.');
    expect(streamingText('transcribe', { transcription: 'text' })).toBe('Streams its text once the recording ends.');
    expect(streamingText('dictate', { transcription: 'none' })).toContain('one piece');
    expect(streamingText('dictate', {})).toBeUndefined();
    expect(streamingText('chat', { transcription: 'live' })).toBeUndefined();
    expect(streamingText('dictate', undefined)).toBeUndefined();
    expect(roleWorks(roleView('speak', { from: 'setting', resolved: { problem: 'No provider' } }))).toBe(false);
  });

  it('says which role a borrowed model comes from, and why', () => {
    const reason = "No metadata model is set and the Decisions model (typesafe/jev-1.14) can't be used, so it uses the Chat model (openrouter/auto).";
    const view = roleView('metadata', { from: 'env', resolved: { model: 'openrouter/auto', provider: 'openrouter' }, fallback: { role: 'chat', reason } });
    expect(resolvedText(view)).toBe(`openrouter/auto on openrouter · ${reason}`);
    expect(resolvedText(roleView('metadata', { from: 'env', resolved: { problem: 'x' }, fallback: { role: 'decide', reason: 'Nothing to use.' } }))).toBe('Nothing to use.');
  });

  it('reads limits: blank leaves a field to the next source, the schema bounds the rest', () => {
    expect(limitsDraft(limitsView())).toEqual({ contextWindow: '', maxOutputTokens: '512', reasoningTokens: '', charsPerToken: '' });
    expect(limitsOf({ contextWindow: '4096', maxOutputTokens: '', reasoningTokens: '', charsPerToken: '3.5' })).toEqual({ ok: true, value: { contextWindow: 4_096, charsPerToken: 3.5 } });
    expect(limitsOf({ contextWindow: 'lots', maxOutputTokens: '', reasoningTokens: '', charsPerToken: '' })).toEqual({ ok: false, problem: 'Context window must be a number.' });
    const small = limitsOf({ contextWindow: '100', maxOutputTokens: '', reasoningTokens: '', charsPerToken: '' });
    expect(small.ok).toBe(false);
  });

  it('saves a role and limits, replacing their rows', async () => {
    const { admin, api } = fakeAdmin();
    await admin.roles.loadRoles();
    const result = await admin.roles.setRole({ role: 'dictate', engine: { engine: 'browser' }, language: 'fr-FR' });
    expect(result.ok).toBe(true);
    expect(admin.roles.role('dictate')?.from).toBe('setting');
    expect(admin.roles.roles.value.value).toHaveLength(17);
    await admin.roles.clearRole('dictate');
    expect(api.clearModelRole.calls).toEqual([[{ role: 'dictate' }]]);
    await admin.roles.loadLimits();
    await admin.roles.setLimits('ollama/qwen2.5:3b', { contextWindow: 8_192 });
    expect(admin.roles.limits.value.value?.find((l) => l.model === 'ollama/qwen2.5:3b')?.limits.contextWindow).toBe(8_192);
  });
});

describe('hub MCP rules', () => {
  const empty: McpSelector = {};

  it('adds and removes entries of every part, refusing what isn’t one', () => {
    let selector = empty;
    for (const [part, text] of [['systems', 'fs'], ['fns', 'fs/* #read'], ['types', 'fs/Entry'], ['context', 'memory/*'], ['resources', 'file:// on fs@laptop']] as const) {
      const added = addEntry(selector, part, text);
      if (!added.ok) { throw new Error(added.problem); }
      selector = added.value;
    }
    expect(selectorSize(selector)).toBe(5);
    expect(entryText('fns', selector)).toEqual(['fs/* #read']);
    expect(entryText('resources', selector)).toEqual(['file:// on fs@laptop']);
    expect(addEntry(selector, 'systems', 'Not A System').ok).toBe(false);
    expect(addEntry(selector, 'types', 'no-slash').ok).toBe(false);
    const removed = removeEntry(selector, 'systems', 0);
    expect(removed.systems).toBeUndefined();
    expect(selectorSize(removed)).toBe(4);
  });

  it('reads fn matchers and resource selectors', () => {
    expect(readFnMatch('fs/read')).toEqual({ ok: true, value: { fn: 'fs/read' } });
    expect(readFnMatch('#write system:fs')).toEqual({ ok: true, value: { tags: ['write'], system: 'fs' } });
    expect(readFnMatch('  ').ok).toBe(false);
    expect(readResourceSelector('file://')).toEqual({ ok: true, value: { uri: 'file://' } });
    expect(readResourceSelector('file:// on fs')).toEqual({ ok: true, value: { uri: 'file://', system: 'fs' } });
  });

  it('makes a route from a name, and connect snippets with or without the secret', () => {
    expect(slugOf('Claude sessions!')).toBe('claude-sessions');
    expect(slugOf('42')).toBeUndefined();
    const mcp = mcpView();
    expect(connectSnippets(mcp, 'http://elsewhere:1').claude).toBe('claude mcp add --transport http claude http://127.0.0.1:4300/mcp/claude --header "Authorization: Bearer <secret>"');
    expect(JSON.parse(connectSnippets(mcp, 'http://elsewhere:1', 'hmcp_x').json)).toEqual({ mcpServers: { claude: { type: 'http', url: mcp.url, headers: { Authorization: 'Bearer hmcp_x' } } } });
    // a path from the hub is made absolute against the page's origin, so the snippet pastes as is
    expect(connectSnippets({ ...mcp, url: '/mcp/rf' }, 'http://192.168.1.5:4300').claude).toContain(' http://192.168.1.5:4300/mcp/rf ');
  });

  it('lists the ready-made MCPs by label and makes one under a free route', () => {
    const other = mcpPresetEntry({ system: 'notes', name: 'notes', label: 'Notes', mcp: { ...mcpPresetEntry().mcp, slug: 'notes', name: 'Notes' } });
    const bare = mcpPresetEntry({ system: 'fs', name: 'bare', label: 'Bare', mcp: undefined });
    expect(presetsOf([mcpPresetEntry(), other, bare]).map((p) => `${p.system}/${p.name}`)).toEqual(['notes/notes', 'tasks/tasks']);
    const tasks = McpSlug.parse('tasks');
    expect(freeSlug(tasks, ['claude'])).toBe('tasks');
    expect(freeSlug(tasks, ['tasks', 'tasks-2'])).toBe('tasks-3');
    expect(freeSlug(McpSlug.parse(`a${'b'.repeat(63)}`), [`a${'b'.repeat(63)}`])).toBe(`a${'b'.repeat(61)}-2`);
    const [preset] = presetsOf([mcpPresetEntry()]);
    if (preset === undefined) { throw new Error('expected a preset'); }
    expect(presetInput(preset.mcp, ActorId.parse('act_ada'), ['tasks'])).toEqual({
      slug: 'tasks-2', name: 'Tasks', instructions: preset.mcp.instructions, rules: preset.mcp.rules, toolMode: 'each', user: 'act_ada', grantees: [], origins: [], enabled: true,
    });
  });

  it('loads the ready-made MCPs and makes one in one click, opening it with its secret', async () => {
    const { admin, api } = fakeAdmin();
    await admin.mcps.load();
    await admin.mcps.loadPresets();
    expect(api.contributions.calls[0]?.[0]).toEqual({ registry: HUB_MCP_PRESETS });
    const preset = admin.mcps.presets.value.value?.[0];
    if (preset === undefined) { throw new Error('expected a preset'); }
    const made = await admin.mcps.makeFrom(preset, ActorId.parse('act_ada'));
    expect(made.ok && made.value.secret).toBe('hmcp_new-secret');
    expect(api.createMcp.calls[0]?.[0]).toMatchObject({ slug: 'tasks', name: 'Tasks', user: 'act_ada', grantees: [], origins: [], enabled: true });
    expect(admin.mcps.making.value).toBe('');
    // a second one takes the next free route
    await admin.mcps.makeFrom(preset, ActorId.parse('act_ada'));
    expect(api.createMcp.calls[1]?.[0]?.slug).toBe('tasks-2');
    expect(admin.mcps.presetProblem.value).toBe('');
  });

  it('edits rules with a live preview, saves, rotates (keeping the secret to show once) and tries the MCP', async () => {
    const { admin, api, probe } = fakeAdmin();
    const id = HubMcpId.parse('mcp_claude');
    await admin.mcp.open(id, 'hmcp_first');
    expect(admin.mcp.secret.value).toBe('hmcp_first');
    expect(admin.mcp.changed.value).toBe(false);
    await flush();
    expect(api.previewMcp.calls).toHaveLength(1);
    admin.mcp.edit({ include: { systems: [SystemName.parse('fs')] }, exclude: {} });
    expect(admin.mcp.changed.value).toBe(true);
    await flush();
    expect(api.previewMcp.calls[1]?.[0]).toEqual({ rules: { include: { systems: ['fs'] }, exclude: {} } });
    expect((await admin.mcp.update()).ok).toBe(true);
    expect(api.updateMcp.calls[0]?.[0]).toMatchObject({ mcp: id, rules: { include: { systems: ['fs'] }, exclude: {} } });
    expect(admin.mcp.changed.value).toBe(false);
    await admin.mcp.rotateSecret();
    expect(admin.mcp.secret.value).toBe('hmcp_rotated-secret');
    await admin.mcp.tryIt('');
    expect(probe.asked).toEqual([{ url: mcpView().url, secret: 'hmcp_rotated-secret' }]);
    expect(admin.mcp.tried.value.value?.tools.map((t) => t.name)).toEqual(['fs_read', 'fs_search']);
    await admin.mcp.tryIt('wrong');
    expect(admin.mcp.tried.problem.value).toBe("Couldn't reach the MCP with that secret.");
    admin.mcp.close();
    expect(admin.mcp.secret.value).toBe('');
  });

  it('switches the Claude system in and out of the grantees, and says the grantees in words', () => {
    expect(claudeGranted(['claude'])).toBe(true);
    expect(withClaude(['notes'], true)).toEqual(['claude', 'notes']);
    expect(withClaude(['claude', 'notes'], false)).toEqual(['notes']);
    expect(withClaude(['claude'], true)).toEqual(['claude']);
    expect(otherGrantees(['claude', 'notes'])).toEqual(['notes']);
    expect(granteeWords([])).toBe('No system gives its sessions these tools.');
    expect(granteeWords(['claude'])).toBe('The Claude system gives its sessions these tools.');
    expect(granteeWords(['notes', 'claude'])).toBe('The Claude system and the notes system give their sessions these tools.');
  });

  it('reads a session’s credential and suggests a label for a new session secret', () => {
    expect(credentialWords('secret')).toEqual({ name: 'Main secret', how: 'The MCP’s own secret' });
    expect(credentialWords('secret:laptop')).toEqual({ name: 'laptop', how: 'Session secret' });
    expect(credentialWords('token:Claude session: Fix the test (0b7c3c56)')).toEqual({ name: 'Claude session: Fix the test (0b7c3c56)', how: 'Session token' });
    expect(suggestedSecretLabel(2)).toBe('session 3');
  });

  it('lists session secrets, issues one (kept to show once) and revokes one', async () => {
    const { admin, api } = fakeAdmin();
    const id = HubMcpId.parse('mcp_claude');
    await admin.mcp.open(id);
    await admin.mcp.loadSecrets();
    expect(admin.mcp.sessionSecrets.value.value?.map((item) => item.label)).toEqual(['laptop']);
    const issued = await admin.mcp.issueSecret('cloud session 12');
    expect(issued.ok).toBe(true);
    expect(api.createMcpSecret.calls[0]?.[0]).toEqual({ mcp: id, label: 'cloud session 12' });
    expect(admin.mcp.issued.value).toEqual({ label: 'cloud session 12', secret: 'hmcp_session-secret' });
    expect(admin.mcp.sessionSecrets.value.value?.map((item) => item.label)).toEqual(['cloud session 12', 'laptop']);
    await admin.mcp.revokeSecret(McpSecretId.parse('mcs_laptop'));
    expect(api.revokeMcpSecret.calls[0]?.[0]).toEqual({ mcp: id, secret: 'mcs_laptop' });
    expect(admin.mcp.sessionSecrets.value.value?.map((item) => item.label)).toEqual(['cloud session 12']);
    admin.mcp.close();
    expect(admin.mcp.issued.value).toBeUndefined();
  });

  it('makes an MCP and lists it', async () => {
    const { admin } = fakeAdmin();
    await admin.mcps.load();
    const made = await admin.mcps.make({ slug: mcpView().slug, name: 'New', instructions: '', rules: { include: {}, exclude: {} }, toolMode: 'static', user: mcpView().user, grantees: [], origins: [], enabled: true });
    expect(made.ok && made.value.secret).toBe('hmcp_new-secret');
    expect(admin.mcps.list.value.value).toHaveLength(2);
  });
});

describe('the MCP probe', () => {
  it('opens a session with the secret, keeps the session, lists the tools and closes it', async () => {
    const sent: { method: string; headers: Headers; body: unknown }[] = [];
    const probe = new HttpMcpProbe((_url, init) => {
      const headers = new Headers(init.headers);
      const body: unknown = JSON.parse(typeof init.body === 'string' ? init.body : '{}');
      sent.push({ method: init.method ?? 'GET', headers, body });
      const method: unknown = typeof body === 'object' && body !== null ? Reflect.get(body, 'method') : undefined;
      const id: unknown = Reflect.get(Object(body), 'id');
      if (init.method === 'DELETE') { return Promise.resolve(new Response(null, { status: 204 })); }
      if (method === 'notifications/initialized') { return Promise.resolve(new Response(null, { status: 202 })); }
      const result = method === 'initialize'
        ? { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'harness', version: '1' }, instructions: 'Hi' }
        : { tools: [{ name: 'fs_read', inputSchema: { type: 'object' } }] };
      return Promise.resolve(new Response(`data: ${JSON.stringify({ jsonrpc: '2.0', id, result })}\n\n`, { headers: { 'content-type': 'text/event-stream', 'mcp-session-id': 's1' } }));
    });
    expect(await probe.tools('http://hub/mcp/x', 'hmcp_k')).toEqual({ server: { name: 'harness', version: '1' }, instructions: 'Hi', tools: [{ name: 'fs_read' }] });
    expect(sent[0]?.headers.get('authorization')).toBe('Bearer hmcp_k');
    expect(sent[2]?.headers.get('mcp-session-id')).toBe('s1');
    expect(sent.map((s) => s.method)).toEqual(['POST', 'POST', 'POST', 'DELETE']);
  });

  it('says when the MCP refuses the secret, answers an error status, or refuses the call', async () => {
    const refused = new HttpMcpProbe(() => Promise.resolve(new Response('no', { status: 401 })));
    await expect(refused.tools('http://hub/mcp/x', 'bad')).rejects.toThrow('The MCP refused that secret.');
    const failing = new HttpMcpProbe(() => Promise.resolve(new Response('{}', { status: 500 })));
    await expect(failing.tools('http://hub/mcp/x', 'k')).rejects.toThrow('The MCP answered 500.');
    const erring = new HttpMcpProbe((_url, init) => {
      const id: unknown = Reflect.get(Object(JSON.parse(typeof init.body === 'string' ? init.body : '{}')), 'id');
      return Promise.resolve(new Response(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32600, message: 'Not for you.' } }), { headers: { 'content-type': 'application/json' } }));
    });
    await expect(erring.tools('http://hub/mcp/x', 'k')).rejects.toThrow('Not for you.');
  });
});

describe('fn metrics', () => {
  it('reads percentiles from a histogram to within a bucket', () => {
    const histogram = new Array<number>(DURATION_BUCKETS.length + 1).fill(0);
    histogram[2] = 8;
    histogram[5] = 2;
    const stats = { count: 10, sum: 0, max: 2_400, histogram };
    expect(percentile(stats, 0.5)).toBe(DURATION_BUCKETS[2]);
    expect(percentile(stats, 0.95)).toBe(DURATION_BUCKETS[5]);
    expect(percentile({ ...stats, count: 0 }, 0.5)).toBeUndefined();
  });

  it('makes the strip and the day bars, keeping the model’s arg mistakes apart from failures', () => {
    const strip = figures(fnMetrics());
    expect(strip.find((f) => f.key === 'retried')?.value).toBe('14');
    expect(strip.find((f) => f.key === 'failed')?.value).toBe('8');
    // the share done is of the fn's real runs: the 14 the model got wrong say nothing of the fn
    expect(strip.find((f) => f.key === 'runs')?.detail).toBe('94% done');
    expect(strip.find((f) => f.key === 'retried')?.label).toBe('Fixed by the model');
    expect(strip.find((f) => f.key === 'retried')?.detail).toContain('not failures');
    expect(failureRate({ done: 118, 'invalid-input': 14, failed: 8, cancelled: 0 })).toBe('6% failed');
    expect(failureRate({ done: 0, 'invalid-input': 3, failed: 0, cancelled: 0 })).toBe('');
    expect(fixedByModel({ done: 1, 'invalid-input': 3, failed: 0, cancelled: 0 })).toBe('3 fixed by the model');
    expect(fixedByModel({ done: 1, 'invalid-input': 0, failed: 0, cancelled: 0 })).toBe('');
    const days = fnDays(7);
    const week = { period: 7, now: T0 };
    const runs = dayBars(days, 'runs', week);
    expect(runs).toHaveLength(7);
    expect(runs[0]?.value).toBe(days[0]?.ran.count);
    // a day the model sent calls back says so apart from failures; a day it didn't leaves it out
    expect(runs.some((bar) => bar.lines[1]?.includes('fixed by the model') === true)).toBe(true);
    expect(runs[0]?.lines[1]).toBe(`${days[0]?.outcomes.done} done · ${days[0]?.outcomes.failed} failed`);
    expect(runs.every((bar) => bar.lines[1]?.includes('retried') !== true)).toBe(true);
    expect(dayBars(days, 'time', week)[0]?.lines[0]).toMatch(/^Typical /);
    // one day with runs still draws every day of the window, the day with runs in its own place
    const one = dayBars(days.slice(-1), 'runs', week);
    expect(one.map((b) => b.day)).toEqual(days.map((d) => d.day));
    expect(one.slice(0, 6).every((b) => b.value === 0 && b.lines[0] === '0 runs')).toBe(true);
    expect(one[6]?.value).toBe(days[6]?.ran.count);
    expect(dayBars([], 'time', { period: 30, now: T0 })).toHaveLength(30);
    expect([niceMax(0), niceMax(7), niceMax(12), niceMax(480)]).toEqual([1, 10, 20, 500]);
  });

  it('follows its fn: a settled run updates the numbers', async () => {
    const { admin, api, user } = fakeAdmin();
    const fn = QualifiedName.parse('fs/read_file');
    await admin.fn.open(fn, 30);
    expect(api.fnMetricsDays.calls[0]?.[0]).toEqual({ fn, days: 30 });
    expect(admin.fn.daily.value.value).toHaveLength(30);
    // its latest runs: the runs list narrowed to the fn
    expect(api.runs.calls[0]?.[0]).toEqual({ query: { filters: [{ field: 'fn', op: 'is', value: fn }], limit: 8 } });
    expect(admin.fn.recent.value.value).toHaveLength(2);
    user.push({ type: 'fn', fn, system: SystemName.parse('fs'), stats: { outcomes: { done: 138, 'invalid-input': 0, failed: 3, cancelled: 0 }, averageCost: 0, averageTime: 40, tokens: 0 } });
    expect(admin.fn.record.value.value?.stats.outcomes.done).toBe(138);
    await flush();
    expect(api.fnMetrics.calls).toHaveLength(2);
  });
});

describe('model calls', () => {
  it('says what a call used, for what, and how big it was', () => {
    expect(unitsText({ modality: 'chat', input: 1_840, output: 212 })).toBe('1.8k in, 212 out');
    expect(unitsText({ modality: 'chat', input: 3, output: 5, cacheWrite: 5_610 })).toBe('5.6k in (5.6k written to cache), 5 out');
    expect(unitsText({ modality: 'transcribe', seconds: 14.2, bytes: 1 })).toBe('14s of audio');
    expect(unitsText({ modality: 'embed', texts: 1, characters: 400, dimensions: 768 })).toBe('1 text, 100 tokens, 768 dims');
    expect(unitsText({ modality: 'decide', questions: 64, characters: 400, tokens: 1_200 })).toBe('64 questions, 1.2k tokens in');
    expect(unitsText({ modality: 'decide', questions: 1, characters: 40, images: 2 })).toBe('1 question, 2 images, 40 characters in');
    expect(callPurpose({ fn: QualifiedName.parse('fs/x'), system: SystemName.parse('fs') })).toBe('for fs/x (fs)');
    expect(callPurpose({ purpose: 'index' })).toBe('hub: index');
    expect(sizeText({ sent: 2_048, received: 10 })).toBe('2.0 KB sent, 10 B received');
    expect(callTook({ status: 'running', startedAt: T0 - 500 }, T0)).toBe(500);
  });

  it('opens a chat call with its interaction', async () => {
    const { admin, api, chatApi } = fakeAdmin();
    api.modelCall = fakeCaller<'modelCall'>(({ id }) => Promise.resolve(modelCall({ id, interaction: 'llm_a' })));
    await admin.modelCalls.open(ModelCallId.parse('mdl_9'));
    expect(admin.modelCalls.opened.value.value?.interaction?.id).toBe('llm_a');
    expect(chatApi.llmCall.calls).toEqual([[{ id: 'llm_a' }]]);
    api.modelCall = fakeCaller<'modelCall'>(({ id }) => Promise.resolve(modelCall({ id, modality: 'embed', units: { modality: 'embed', texts: 1, characters: 4, dimensions: 768 } })));
    await admin.modelCalls.open(ModelCallId.parse('mdl_10'));
    expect(admin.modelCalls.opened.value.value?.interaction).toBeUndefined();
  });
});

describe('instances and packages', () => {
  it('opens an instance, saves its own config, exports its data and removes it', async () => {
    const { admin, api } = fakeAdmin();
    const key = { system: SystemName.parse('fs'), instance: InstanceName.parse('laptop') };
    await admin.instance.open(key);
    expect(admin.instance.view.value?.description).toBe('Ada’s laptop');
    const saved = await admin.instance.configure({ roots: [] });
    expect(saved).toEqual({ ok: true, version: 3 });
    expect(api.configureSystem.calls[0]?.[0]).toEqual({ system: 'fs', instance: 'laptop', config: { roots: [] } });
    const exported = await admin.instance.exportData(true);
    expect(exported).toEqual({ ok: true, value: { url: '/_files/export.zip', size: 2_048 } });
    expect(api.exportSystemData.calls[0]?.[0]).toEqual({ ...key, withSecrets: true });
    expect(await admin.instance.remove()).toBe(true);
  });

  it('knows whether its system runs one instance, and exports a named instance from the system’s page', async () => {
    const { admin, api } = fakeAdmin();
    api.system = fakeCaller<'system'>(() => Promise.resolve(systemView({ instanceMode: 'one' })));
    await admin.instance.open({ system: SystemName.parse('fs'), instance: InstanceName.parse('main') });
    expect(admin.instance.configForm.value.value?.instanceMode).toBe('one');
    admin.instance.close();
    const main = { system: SystemName.parse('code'), instance: InstanceName.parse('main') };
    expect(await admin.instance.exportData(false, main)).toEqual({ ok: true, value: { url: '/_files/export.zip', size: 2_048 } });
    expect(api.exportSystemData.calls.at(-1)?.[0]).toEqual(main);
    expect(await admin.instance.exportData(false)).toEqual({ ok: false, problem: 'No instance is open.' });
  });

  it('uploads a package zip with progress and installs it as an instance', async () => {
    const { admin, api, sender } = fakeAdmin();
    expect(isPackageFile({ name: 'fs-0.4.0.zip' })).toBe(true);
    const zip = new File(['PK'], 'fs-0.4.0.zip', { type: 'application/zip' });
    const refused = await admin.packages.installZip(zip, { instance: 'Bad Name', autoStart: true });
    expect(refused.ok).toBe(false);
    const result = await admin.packages.installZip(zip, { instance: 'desk', autoStart: false });
    expect(result).toEqual({ ok: true, value: { system: 'fs', instance: 'desk' } });
    expect(sender.sent).toHaveLength(1);
    expect(admin.packages.progress.value).toBe(1);
    expect(api.installPackage.calls[0]?.[0]).toMatchObject({ instance: 'desk', autoStart: false, zip: { mime: 'application/zip' } });
    expect((await admin.packages.installZip(new File(['x'], 'notes.txt'), { instance: '', autoStart: true })).ok).toBe(false);
  });
});

describe('the pairing page', () => {
  it('approves with an instance and config, then follows the system until it connects', async () => {
    const { admin, api, user } = fakeAdmin();
    const store = admin.pairing;
    const id = PairingId.parse('par_qr');
    api.pairing = fakeCaller<'pairing'>(() => Promise.resolve(pairing({ id, name: 'fs', code: '483912', expiresAt: Date.now() + 60_000 })));
    expect(store.phase.value).toBe('loading');
    await store.open(id);
    expect(store.phase.value).toBe('waiting');
    expect(store.codeMatches('483912')).toBe(true);
    expect(store.codeMatches('111111')).toBe(false);
    api.approvePairing = fakeCaller<'approvePairing'>(() => Promise.resolve({ system: SystemName.parse('fs') }));
    await store.approve(InstanceName.parse('laptop'), { roots: [] });
    expect(api.approvePairing.calls[0]?.[0]).toEqual({ pairing: id, approve: true, instance: 'laptop', config: { roots: [] } });
    expect(store.phase.value).toBe('joining');
    user.push({ type: 'system', system: SystemName.parse('fs'), status: 'connected' });
    expect(store.phase.value).toBe('connected');
  });

  it('says when a request expired, was refused, or was answered elsewhere', async () => {
    const { api, user } = fakeAdmin();
    const store = new PairingPageStore(api, user.subscribe, () => T0);
    const id = PairingId.parse('par_old');
    api.pairing = fakeCaller<'pairing'>(() => Promise.resolve(pairing({ id, expiresAt: T0 - 1 })));
    await store.open(id);
    expect(store.phase.value).toBe('expired');
    api.pairing = fakeCaller<'pairing'>(() => Promise.resolve(pairing({ id, expiresAt: T0 + 60_000 })));
    await store.open(id);
    user.push({ type: 'pairing', pairing: pairing({ id, status: 'approved', expiresAt: T0 + 60_000 }) });
    expect(store.phase.value).toBe('elsewhere');
    expect(await store.refuse()).toBe(true);
    expect(store.phase.value).toBe('refused');
  });
});
