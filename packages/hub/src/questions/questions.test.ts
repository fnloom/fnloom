import { NEW_CONTEXT_STATUS_OPTION, QualifiedName, ResourceUri, SystemName, type ContextRecord } from '@fnloom/core';
import { describe, expect, it } from 'vitest';
import { allRows } from '../store/rows.ts';
import { ALICE, BOB, bytes, HUB_ACTOR, resourcesRig, statOf } from '../resources/testing.ts';
import { SPLIT_REASON, splitItemName } from './apply.ts';
import { metadataHash, METADATA_INSTRUCTIONS } from './metadata.ts';
import { metadataAnswer, RuleDecider } from './testing.ts';
import { needsCheck, needsMetadata } from './worker.ts';

const q = (name: string) => QualifiedName.parse(name);
const who = { actor: ALICE };
const admin = { actor: ALICE, admin: true };
const META = { model: 'meta-model', provider: 'test' };
const signal = (): AbortSignal => new AbortController().signal;

async function rig() {
  const r = await resourcesRig();
  r.metadataModel.model = META;
  return r;
}

/** A context row the tests put straight in the store. */
function item(name: string, extra: Partial<ContextRecord> = {}, content = `About ${name}.`): ContextRecord {
  const slash = name.indexOf('/');
  return {
    name: q(name), system: SystemName.parse(name.slice(0, slash)), status: 'active', stale: false, updatedAt: 1, lastModified: 1, mentions: { context: [], fns: [] },
    decl: { name: name.slice(slash + 1), description: `About ${name}`, content, imports: [], fns: [], suggestFns: [], suggest: 'both', visible: 'both', tags: [] }, ...extra,
  };
}

describe('the metadata prompt', () => {
  it('explains what context is and every field, and stays general', () => {
    for (const word of ['context item', 'fns', 'question', 'when', 'askedBy', 'validUntil', 'answer', 'several entries']) expect(METADATA_INSTRUCTIONS).toContain(word);
    expect(METADATA_INSTRUCTIONS).not.toMatch(/grocer|shopping/i);
  });
});

describe('metadata extraction', () => {
  it('fills a memory\'s question, when and who asked from the metadata model, in the background', async () => {
    const r = await rig();
    const { name } = await r.context.remember({ text: 'Reports go out on Fridays.', scope: 'user' }, who);
    r.chat.answer(metadataAnswer([{ question: 'Which day do reports go out?', when: 'When planning or sending a report.', askedBy: 'person' }]));
    const outcome = await r.questions.worker.pass(signal());
    expect(outcome.extracted).toEqual([name]);
    const record = await r.store.table('context').get(name);
    expect(record).toMatchObject({ decl: { question: 'Which day do reports go out?', when: 'When planning or sending a report.' }, askedBy: 'person', status: 'active' });
    expect(record?.metadata).toMatchObject({ model: 'meta-model', fields: ['question', 'when', 'askedBy'] });
    expect(r.chat.asked[0]).toContain('Reports go out on Fridays.');
    // no sampling settings: a model that takes no temperature (Claude Haiku 5.5) would find no endpoint on OpenRouter
    expect(r.chat.requests[0]?.temperature).toBeUndefined();
    // filled for its text: the next pass has nothing to do; a new text fills it again
    expect((await r.questions.worker.pass(signal())).extracted).toEqual([]);
    await r.context.update({ name, text: 'Reports go out on Thursdays.' }, who);
    r.chat.answer(metadataAnswer([{ question: 'Which day do reports go out now?' }]));
    expect((await r.questions.worker.pass(signal())).extracted).toEqual([name]);
    expect((await r.store.table('context').get(name))?.decl.question).toBe('Which day do reports go out now?');
  });

  it('never overwrites a question a person gave, and does nothing while no metadata model is set', async () => {
    const r = await rig();
    const { name } = await r.context.remember({ text: 'Use tabs.', scope: 'user', question: 'Tabs or spaces?' }, who);
    r.metadataModel.model = undefined;
    expect((await r.questions.worker.pass(signal())).extracted).toEqual([]);
    r.metadataModel.model = META;
    r.chat.answer(metadataAnswer([{ question: 'How should code be indented?' }]));
    await r.questions.worker.pass(signal());
    const record = await r.store.table('context').get(name);
    expect(record?.decl.question).toBe('Tabs or spaces?');
    expect(record?.metadata?.fields).not.toContain('question');
  });

  it('splits an item answering several questions into hub items, hides the original, and makes it whole again', async () => {
    const r = await rig();
    const { name } = await r.context.remember({ text: 'Reports go out on Fridays. The office closes at six.', scope: 'everyone' }, admin);
    r.chat.answer(metadataAnswer([
      { question: 'Which day do reports go out?', answer: 'Reports go out on Fridays.' },
      { question: 'When does the office close?', answer: 'The office closes at six.' },
    ]));
    await r.questions.worker.pass(signal());
    const original = await r.store.table('context').get(name);
    const parts = [splitItemName(name, 'Which day do reports go out?'), splitItemName(name, 'When does the office close?')];
    expect(original).toMatchObject({ status: 'hidden', statusReason: SPLIT_REASON, split: { into: parts } });
    const first = await r.store.table('context').get(parts[0] ?? q('x/none'));
    expect(first).toMatchObject({ status: 'active', split: { from: name }, decl: { content: 'Reports go out on Fridays.', question: 'Which day do reports go out?' }, origin: { type: 'memory' } });
    expect(r.indexer.items.has(`context:${parts[1] ?? ''}`)).toBe(true);
    // the split items have their own metadata: nothing more to fill
    expect(first === undefined ? true : needsMetadata(first)).toBe(false);
    // filled again with one question: the split items go and the original is back in use
    r.chat.answer(metadataAnswer([{ question: 'What is the office routine?' }]));
    const again = await r.questions.review.reextract({ names: [name] }, admin, signal());
    expect(again.done).toEqual([{ name, fields: ['question', 'when', 'askedBy'] }]);
    expect(await r.store.table('context').get(name)).toMatchObject({ status: 'active', decl: { question: 'What is the office routine?' } });
    expect(await r.store.table('context').get(parts[0] ?? q('x/none'))).toBeUndefined();
  });

  it('splits a system\'s own item only when asked, and splits it again when its new version comes', async () => {
    const r = await rig();
    await r.store.table('context').put(item('fs/guide', {}, 'Paths are relative. Writes ask first.'));
    const guide = await r.store.table('context').get(q('fs/guide'));
    expect(guide === undefined ? true : needsMetadata(guide)).toBe(false);
    r.chat.answer(metadataAnswer([{ question: 'Are paths relative?', answer: 'Paths are relative.' }, { question: 'Do writes ask first?', answer: 'Writes ask first.' }]));
    const done = await r.questions.review.reextract({ names: [q('fs/guide')] }, admin, signal());
    expect(done.done[0]?.split).toHaveLength(2);
    const split = await r.store.table('context').get(q('fs/guide'));
    expect(split).toMatchObject({ status: 'hidden', split: { into: done.done[0]?.split } });
    // its system sends a new version: the background job splits it again
    if (split === undefined) throw new Error('no guide');
    await r.store.table('context').put({ ...split, decl: { ...split.decl, content: 'Paths are absolute. Writes ask first. Reads never ask.' } });
    const changed = await r.store.table('context').get(q('fs/guide'));
    expect(changed === undefined ? false : needsMetadata(changed)).toBe(true);
    r.chat.answer(metadataAnswer([{ question: 'Are paths absolute?' }, { question: 'Do writes ask first?' }, { question: 'Do reads ask?' }]));
    await r.questions.worker.pass(signal());
    expect((await r.store.table('context').get(q('fs/guide')))?.split?.into).toHaveLength(3);
    // the part whose question went away is gone
    expect(await r.store.table('context').get(splitItemName(q('fs/guide'), 'Are paths relative?'))).toBeUndefined();
  });

  it('keeps an item injected into agents\' prompts whole, and makes one split before whole again', async () => {
    const r = await rig();
    const inject = { into: ['hub/chat*'], order: 10, requires: [] };
    const base = item('hub/finding', {}, 'Find fns with a search. Find context with another search.');
    await r.store.table('context').put({ ...base, decl: { ...base.decl, inject } });
    r.chat.answer(metadataAnswer([{ question: 'How do I find fns?', answer: 'Find fns with a search.' }, { question: 'How do I find context?', answer: 'Find context with another search.' }]));
    const done = await r.questions.review.reextract({ names: [q('hub/finding')] }, admin, signal());
    expect(done.done[0]?.split).toBeUndefined();
    expect(await r.store.table('context').get(q('hub/finding'))).toMatchObject({ status: 'active', decl: { question: 'How do I find fns?' } });
    // one split before this rule: the job picks it up, and it is whole and active again with its split items gone
    const part = splitItemName(q('hub/finding'), 'How do I find context?');
    await r.store.table('context').put({ ...item('hub/finding.q-1', {}, 'Find context with another search.'), name: part, split: { from: q('hub/finding') } });
    const was = await r.store.table('context').get(q('hub/finding'));
    if (was === undefined) throw new Error('no item');
    const split: ContextRecord = { ...was, status: 'hidden', statusReason: SPLIT_REASON, split: { into: [part] } };
    expect(needsMetadata(split)).toBe(true);
    await r.store.table('context').put(split);
    r.chat.answer(metadataAnswer([{ question: 'How do I find fns?' }, { question: 'How do I find context?' }]));
    await r.questions.worker.pass(signal());
    expect(await r.store.table('context').get(q('hub/finding'))).toMatchObject({ status: 'active' });
    expect((await r.store.table('context').get(q('hub/finding')))?.split).toBeUndefined();
    expect(await r.store.table('context').get(part)).toBeUndefined();
  });

  it('refuses to re-extract for anyone but an admin, and says why an item fails', async () => {
    const r = await rig();
    await expect(r.questions.review.reextract({ names: [q('fs/none')] }, who, signal())).rejects.toMatchObject({ status: 403 });
    const result = await r.questions.review.reextract({ names: [q('fs/none')] }, admin, signal());
    expect(result.failed[0]?.reason).toMatch(/no context/);
  });
});

describe('the background job\'s selection', () => {
  it('fills hub items without metadata or with changed text, never system items, hidden ones or plan questions', () => {
    const memory = item('memory/a', { system: SystemName.parse('hub'), origin: { type: 'memory', scope: { to: 'everyone' }, author: ALICE } });
    expect(needsMetadata(memory)).toBe(true);
    const filled = { ...memory, metadata: { model: 'm', at: 1, contentHash: metadataHash(memory), fields: [] } };
    expect(needsMetadata(filled)).toBe(false);
    expect(needsMetadata({ ...filled, decl: { ...filled.decl, content: 'changed' } })).toBe(true);
    expect(needsMetadata(item('fs/guide'))).toBe(false);
    expect(needsMetadata({ ...memory, status: 'hidden' })).toBe(false);
    expect(needsMetadata({ ...memory, status: 'hidden', statusReason: SPLIT_REASON })).toBe(true);
    expect(needsMetadata({ ...memory, status: 'pending_plan' })).toBe(false);
    expect(needsMetadata({ ...memory, status: 'pending_approval' })).toBe(true);
    expect(needsMetadata({ ...memory, decl: { ...memory.decl, content: '' } })).toBe(false);
    expect(needsMetadata({ ...memory, systemOff: true })).toBe(false);
  });

  it('checks every item in use or waiting for approval, once per text', () => {
    const guide = item('fs/guide');
    expect(needsCheck(guide)).toBe(true);
    expect(needsCheck({ ...guide, checked: { contentHash: metadataHash(guide), at: 1 } })).toBe(false);
    expect(needsCheck({ ...guide, status: 'pending_approval' })).toBe(true);
    expect(needsCheck({ ...guide, status: 'hidden' })).toBe(false);
    expect(needsCheck({ ...guide, status: 'not_applicable' })).toBe(false);
  });

  it('works a batch at a time and says when more is left', async () => {
    const r = await rig();
    for (const i of [1, 2, 3, 4, 5]) await r.context.remember({ text: `Fact number ${i}.`, scope: 'user', title: `fact ${i}` }, who);
    for (let i = 0; i < 5; i += 1) r.chat.answer(metadataAnswer([{ question: `Which fact is ${i}?` }]));
    const first = await r.questions.worker.pass(signal());
    expect(first.extracted).toHaveLength(4);
    expect(first.more).toBe(true);
    const second = await r.questions.worker.pass(signal());
    expect(second.extracted).toHaveLength(1);
    expect(second.more).toBe(false);
  });
});

describe('the duplicate and contradiction check', () => {
  /** Same question when both items are about reports; the answers disagree when one says Friday and the other Thursday. */
  const rule = (instructions: string, input: string): number => {
    if (instructions.includes('the same question')) return input.includes('report') && instructions.includes('report') ? 0.9 : 0.1;
    return (input.includes('Friday') && instructions.includes('Thursday')) || (input.includes('Thursday') && instructions.includes('Friday')) ? 0.8 : 0.1;
  };

  it('marks the older of two items asking the same question, flags disagreeing answers on both, and checks once', async () => {
    const r = await rig();
    r.metadataModel.model = undefined;
    r.decisions.decider = new RuleDecider(rule);
    await r.store.table('context').put(item('memory/old', { system: SystemName.parse('hub'), lastModified: 10 }, 'Each report goes out on Friday.'));
    await r.store.table('context').put(item('memory/office', { system: SystemName.parse('hub'), lastModified: 20 }, 'The office closes at six.'));
    await r.store.table('context').put(item('memory/new', { system: SystemName.parse('hub'), lastModified: 30 }, 'Each report goes out on Thursday.'));
    const outcome = await r.questions.checker.check(q('memory/new'), signal());
    expect(outcome?.compared).toEqual([q('memory/office'), q('memory/old')]);
    expect(outcome?.duplicates).toEqual([{ older: q('memory/old'), newer: q('memory/new') }]);
    const old = await r.store.table('context').get(q('memory/old'));
    expect(old?.duplicate?.of).toBe(q('memory/new'));
    expect(typeof old?.duplicate?.similarity).toBe('number');
    expect(old?.contradiction).toMatchObject({ of: q('memory/new') });
    expect((await r.store.table('context').get(q('memory/new')))?.contradiction).toMatchObject({ of: q('memory/old') });
    expect((await r.store.table('context').get(q('memory/office')))?.duplicate).toBeUndefined();
    // all of one item's questions went in one decision
    expect(r.decisions.decider.calls).toHaveLength(1);
    expect(Object.keys(r.decisions.decider.calls[0]?.questions ?? {})).toEqual(['same_0', 'disagree_0', 'same_1', 'disagree_1']);
    // checked for its text: the background job leaves it until it changes
    const fresh = await r.store.table('context').get(q('memory/new'));
    expect(fresh === undefined ? true : needsCheck(fresh)).toBe(false);
  });

  it('never flags a pair a person said are not duplicates', async () => {
    const r = await rig();
    r.decisions.decider = new RuleDecider(rule);
    await r.store.table('context').put(item('memory/old', { system: SystemName.parse('hub'), lastModified: 10 }, 'Each report goes out on Friday.'));
    await r.store.table('context').put(item('memory/new', { system: SystemName.parse('hub'), lastModified: 30 }, 'Each report goes out on Friday too.'));
    await r.questions.checker.check(q('memory/new'), signal());
    expect((await r.store.table('context').get(q('memory/old')))?.duplicate?.of).toBe(q('memory/new'));
    await expect(r.questions.review.notDuplicate({ name: q('memory/old'), of: q('memory/new') }, who)).rejects.toMatchObject({ status: 403 });
    await r.questions.review.notDuplicate({ name: q('memory/old'), of: q('memory/new') }, admin);
    const cleared = await r.store.table('context').get(q('memory/old'));
    expect(cleared?.duplicate).toBeUndefined();
    expect(cleared?.notDuplicates).toEqual([q('memory/new')]);
    expect((await r.store.table('context').get(q('memory/new')))?.notDuplicates).toEqual([q('memory/old')]);
    await r.questions.checker.check(q('memory/new'), signal());
    expect((await r.store.table('context').get(q('memory/old')))?.duplicate).toBeUndefined();
  });

  it('does nothing without a decision model', async () => {
    const r = await rig();
    await r.store.table('context').put(item('memory/a', { system: SystemName.parse('hub') }));
    expect(await r.questions.checker.check(q('memory/a'), signal())).toBeUndefined();
  });
});

describe('managing statuses', () => {
  it('approves, hides, restores and confirms removals in bulk, keeping who, why and when', async () => {
    const r = await rig();
    await r.store.table('context').put(item('fs/new', { status: 'pending_approval' }));
    await r.store.table('context').put(item('fs/gone', { status: 'pending_removal' }));
    await r.store.table('context').put(item('fs/on'));
    const result = await r.questions.review.setStatus({ names: [q('fs/new'), q('fs/on')], action: 'approve', reason: 'Looks right.' }, admin);
    expect(result).toEqual({ changed: [{ name: q('fs/new'), status: 'active' }], skipped: [{ name: q('fs/on'), reason: 'it is not waiting for approval' }] });
    expect((await r.store.table('context').get(q('fs/new')))?.statusHistory).toEqual([{ status: 'active', from: 'pending_approval', by: ALICE, reason: 'Looks right.', at: r.time.now }]);
    await r.questions.review.setStatus({ names: [q('fs/on')], action: 'hide' }, admin);
    expect((await r.store.table('context').get(q('fs/on')))?.status).toBe('hidden');
    await r.questions.review.setStatus({ names: [q('fs/on')], action: 'restore' }, admin);
    expect((await r.store.table('context').get(q('fs/on')))?.status).toBe('active');
    expect((await r.questions.review.setStatus({ names: [q('fs/gone')], action: 'confirm_removal' }, admin)).changed).toEqual([{ name: q('fs/gone'), status: 'removed' }]);
    expect(await r.store.table('context').get(q('fs/gone'))).toBeUndefined();
  });

  it('lets a memory\'s author hide and restore it, and nobody else but an admin', async () => {
    const r = await rig();
    const { name } = await r.context.remember({ text: 'Mine, for the team.', scope: 'everyone' }, who);
    expect((await r.questions.review.setStatus({ names: [name], action: 'hide' }, { actor: BOB })).skipped).toHaveLength(1);
    expect((await r.questions.review.setStatus({ names: [name], action: 'hide' }, who)).changed).toHaveLength(1);
    expect((await r.questions.review.setStatus({ names: [name], action: 'restore' }, who)).changed).toHaveLength(1);
    expect((await r.questions.review.setStatus({ names: [name], action: 'confirm_removal' }, who)).skipped).toHaveLength(1);
  });

  it('lists Review: duplicates with the other item, contradictions, approvals and removals, with counts', async () => {
    const r = await rig();
    await r.store.table('context').put(item('fs/old', { duplicate: { of: q('fs/new'), reason: 'same', at: 5 } }));
    await r.store.table('context').put(item('fs/new'));
    await r.store.table('context').put(item('fs/wait', { status: 'pending_approval' }));
    await r.store.table('context').put(item('fs/gone', { status: 'pending_removal' }));
    // a flag on an item merged away is not for Review
    await r.store.table('context').put(item('fs/merged', { status: 'hidden', duplicate: { of: q('fs/new'), reason: 'same', at: 5 } }));
    const page = await r.questions.review.review({}, admin);
    expect(page.counts).toEqual({ duplicate: 1, contradiction: 0, pending_approval: 1, pending_removal: 1 });
    const duplicate = page.items.find((entry) => entry.kind === 'duplicate');
    expect(duplicate).toMatchObject({ item: { name: q('fs/old') }, other: { name: q('fs/new') }, flag: { reason: 'same' } });
    expect((await r.questions.review.review({ kinds: ['pending_removal'] }, admin)).items.map((entry) => entry.item.name)).toEqual([q('fs/gone')]);
  });

  it('keeps an item made from a resource section that went away working until an admin confirms', async () => {
    const r = await rig();
    const doc = ResourceUri.parse('file://main/guide.md');
    r.raw.serve({ stat: statOf(doc, { format: 'markdown', mime: 'text/markdown' }), bytes: bytes('# Install\nRun it.\n# Remove\nDelete it.\n') });
    await r.context.fromResource({ uri: doc, copy: 'live' }, admin);
    const removeItem = (await allRows(r.store.table('context'))).find((row) => row.origin?.type === 'resource' && row.origin.section !== undefined && row.decl.content?.includes('Delete') === true);
    if (removeItem?.origin?.type !== 'resource' || removeItem.origin.section === undefined) throw new Error('no section item');
    await r.context.sectionsChanged(doc, [], [removeItem.origin.section]);
    expect(await r.store.table('context').get(removeItem.name)).toMatchObject({ status: 'pending_removal', statusReason: `${doc} no longer has the section it was made from.` });
  });

  it('starts context made from resources as the admin\'s setting says; memory is always active', async () => {
    const r = await rig();
    expect((await r.questions.review.newContextStatus()).value).toBe('active');
    await expect(r.questions.review.setNewContextStatus('pending_approval', who)).rejects.toMatchObject({ status: 403 });
    await r.questions.review.setNewContextStatus('pending_approval', admin);
    expect(await r.store.table('hubOptions').get(NEW_CONTEXT_STATUS_OPTION)).toMatchObject({ value: 'pending_approval', setBy: ALICE });
    const doc = ResourceUri.parse('file://main/notes.md');
    r.raw.serve({ stat: statOf(doc, { format: 'markdown', mime: 'text/markdown' }), bytes: bytes('# One\nFirst.\n') });
    const made = await r.context.fromResource({ uri: doc, copy: 'live' }, admin);
    for (const name of made.created) expect((await r.store.table('context').get(name))?.status).toBe('pending_approval');
    const { name } = await r.context.remember({ text: 'Remember me.', scope: 'user' }, who);
    expect((await r.store.table('context').get(name))?.status).toBe('active');
    // made again, an approved item keeps its status
    const [first] = made.created;
    if (first === undefined) throw new Error('nothing made');
    await r.questions.review.setStatus({ names: [first], action: 'approve' }, admin);
    await r.context.fromResource({ uri: doc, copy: 'live' }, admin);
    expect((await r.store.table('context').get(first))?.status).toBe('active');
  });
});

describe('merging', () => {
  it('keeps one item, moves drawn links and mentions to it, and hides the other', async () => {
    const r = await rig();
    await r.store.table('context').put(item('fs/keep'));
    await r.store.table('context').put(item('fs/drop', { duplicate: { of: q('fs/keep'), reason: 'same', at: 1 } }));
    await r.store.table('context').put(item('fs/other', { mentions: { context: [q('fs/drop')], fns: [] } }));
    await r.graph.author({ from: q('fs/other'), to: { kind: 'context', name: q('fs/drop') }, relation: 'related', weight: 0.7, by: ALICE });
    await r.graph.author({ from: q('fs/drop'), to: { kind: 'fn', name: q('fs/read') }, relation: 'brings', weight: 1, by: ALICE });
    // the mention, as the graph derives it
    r.graph.edges.set('mention', { from: q('fs/other'), to: { kind: 'context', name: q('fs/drop') }, toKey: 'context:fs/drop', relation: 'mentions', weight: 0.5, source: 'mentioned', updatedAt: 0 });
    await expect(r.questions.review.merge({ keep: q('fs/keep'), drop: q('fs/drop') }, who)).rejects.toMatchObject({ status: 403 });
    const result = await r.questions.review.merge({ keep: q('fs/keep'), drop: q('fs/drop') }, admin);
    expect(result).toEqual({ kept: q('fs/keep'), hidden: q('fs/drop'), links: 2, mentions: 1 });
    expect((await r.graph.backlinks({ kind: 'context', name: q('fs/keep') })).map((edge) => `${edge.from} ${edge.relation}`)).toContain('fs/other related');
    expect((await r.graph.links(q('fs/keep'))).map((edge) => edge.toKey)).toContain('fn:fs/read');
    expect((await r.store.table('context').get(q('fs/other')))?.mentions.context).toEqual([q('fs/keep')]);
    const dropped = await r.store.table('context').get(q('fs/drop'));
    expect(dropped).toMatchObject({ status: 'hidden', statusReason: 'Merged into fs/keep.' });
    expect(dropped?.duplicate).toBeUndefined();
  });
});

describe('the plan\'s own matching', () => {
  it('matches a question to an open plan question, which normal search never returns', async () => {
    const r = await rig();
    r.decisions.decider = new RuleDecider((instructions) => (instructions.includes('Which database?') && instructions.includes('database') ? 0.9 : 0.1));
    await r.store.table('context').put(item('hub/plan.db', { system: SystemName.parse('hub'), status: 'pending_plan', decl: { ...item('hub/plan.db').decl, question: 'Which database should it use?', content: '' } }));
    const matches = await r.questions.matchPlanQuestions(['Which database?'], signal());
    expect(matches?.[0]?.match?.record.name).toBe(q('hub/plan.db'));
    expect(HUB_ACTOR).toBeDefined();
  });
});
