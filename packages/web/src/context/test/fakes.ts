/**
 * Test doubles for the context pages: callers answering from the in-memory graph (`ContextGraphDouble`, which the
 * mock hub answers from too), a context-event channel a test pushes into, and the store built on them.
 */
import { ContextFeedbackId, ContextProposalId, ContextTestId, FnSearchQuery, IDS, QualifiedName, SetPlanAgentArgs, type ContextTraceId, type TraceStep } from '@fnloom/core';
import { ApiError } from '@ayepi/core/client';
import { fakeCaller } from '../../test/fakes.ts';
import type { ContextEvents } from '../api/context.ts';
import { ContextStore } from '../state/context.ts';
import { ContextInsightStore } from '../state/insight.ts';
import { InsightDouble } from './insight.ts';
import { ContextGraphDouble, fixtureGraph, T_CONTEXT } from './graph.ts';
import { reviewSamples, type ReviewWho } from './review.ts';
import { PlanDouble } from './plans.ts';
import { OwnersDouble, sampleHistory } from './owners.ts';

export { contextLink, contextRecord, fixtureGraph, T_CONTEXT } from './graph.ts';
export { reviewSamples } from './review.ts';
export { InsightDouble, sampleTrace } from './insight.ts';
export { OwnersDouble, sampleGroups, sampleHistory, sampleProposals } from './owners.ts';

/** The fixture graph with the Review samples (duplicates, contradictions, waiting items, splits, metadata and history). */
export function reviewGraph(author = IDS.actor.parse('act_ada')): ReturnType<typeof fixtureGraph> {
  const graph = fixtureGraph(author);
  return { records: [...graph.records, ...reviewSamples(T_CONTEXT, author)], links: graph.links };
}

/** A context-event channel a test pushes into. */
export function fakeContextEvents(): { readonly events: ContextEvents; push(name: QualifiedName): void; readonly listeners: number } {
  const listeners = new Set<(name: QualifiedName) => void>();
  return {
    events: (listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    push: (changed) => { for (const listener of listeners) { listener(changed); } },
    get listeners() { return listeners.size; },
  };
}

/** Run `work` as a call would: its answer resolved, its refusal rejected. */
const answer = <R>(work: () => R): Promise<R> => Promise.resolve().then(work);

/** Callers answering from an in-memory graph the way the hub does. */
export function fakeContextApi(graph = fixtureGraph(), who: ReviewWho = { actor: IDS.actor.parse('act_ada'), admin: true }) {
  const state = new ContextGraphDouble(who.actor, undefined, graph);
  const plans = new PlanDouble(who.actor);
  const owners = new OwnersDouble();
  return {
    state,
    plans,
    owners,
    api: {
      list: fakeCaller<'contexts'>((query) => answer(() => state.list(query ?? {}))),
      item: fakeCaller<'contextItem'>((body) => answer(() => state.item(body.name))),
      remember: fakeCaller<'remember'>((args) => answer(() => state.remember(args))),
      updateMemory: fakeCaller<'updateMemory'>((args) => answer(() => state.update(args))),
      forget: fakeCaller<'forget'>((body) => answer(() => state.forget(body.name))),
      link: fakeCaller<'linkContext'>((body) => answer(() => state.link(body))),
      unlink: fakeCaller<'unlinkContext'>((body) => answer(() => state.unlink(body))),
      fromResource: fakeCaller<'contextFromResource'>((args) => answer(() => state.fromResource(args))),
      values: fakeCaller<'listValues'>((body) => answer(() => state.values(body.field))),
      metadata: fakeCaller<'contextMetadata'>((body) => answer(() => state.review.metadata(body.name))),
      setStatus: fakeCaller<'setContextStatus'>((args) => answer(() => state.review.setStatus(args, who))),
      review: fakeCaller<'contextReview'>((query) => answer(() => state.review.review(query))),
      merge: fakeCaller<'mergeContext'>((args) => answer(() => state.review.merge(args, who))),
      notDuplicate: fakeCaller<'notDuplicate'>((args) => answer(() => state.review.notDuplicate(args, who))),
      reextract: fakeCaller<'reextractContext'>((args) => answer(() => state.review.reextract(args.names, who))),
      newStatus: fakeCaller<'newContextStatus'>(() => answer(() => state.review.setting)),
      setNewStatus: fakeCaller<'setNewContextStatus'>((body) => answer(() => state.review.setNewStatus(body.value, who))),
      plans: fakeCaller<'contextPlans'>(() => answer(() => plans.list())),
      plan: fakeCaller<'contextPlan'>((body) => answer(() => plans.get(body))),
      answerPlan: fakeCaller<'answerPlan'>((args) => answer(() => plans.answer(args, who.actor))),
      researchChoices: fakeCaller<'planResearchChoices'>(() => answer(() => plans.choices())),
      planNotes: fakeCaller<'planNotes'>((body) => answer(() => plans.notesView(body.run))),
      planAgent: fakeCaller<'planAgent'>(() => answer(() => plans.agent())),
      setPlanAgent: fakeCaller<'setPlanAgent'>((args) => answer(() => plans.setAgent(SetPlanAgentArgs.parse(args ?? {})))),
      searchPlan: fakeCaller<'searchFns'>((query) => answer(() => plans.search(FnSearchQuery.parse(query ?? {})))),
      groups: fakeCaller<'contextGroups'>(() => answer(() => ({ groups: owners.groups }))),
      addGroup: fakeCaller<'addContextGroup'>((args) => answer(() => {
        const made = { id: 'grp_new', name: args.name, ...(args.parent === undefined ? {} : { parent: args.parent }), owner: who.actor, level: 'manage' as const, path: [args.name], items: 0, proposals: 0, wellKnown: false };
        owners.groups = [...owners.groups, made];
        return made;
      })),
      updateGroup: fakeCaller<'updateContextGroup'>((args) => answer(() => {
        const found = owners.groups.find((group) => group.id === args.id);
        if (found === undefined) { throw new Error('no such group'); }
        const next = { ...found, ...(args.name === undefined ? {} : { name: args.name }) };
        owners.groups = owners.groups.map((group) => (group.id === args.id ? next : group));
        return next;
      })),
      removeGroup: fakeCaller<'removeContextGroup'>((args) => answer(() => { owners.groups = owners.groups.filter((group) => group.id !== args.id); return { removed: true, moved: 0 }; })),
      switchGroup: fakeCaller<'switchContextGroup'>((args) => answer(() => {
        owners.groups = owners.groups.map((group) => (group.id === args.id ? { ...group, off: !args.on } : group));
        const found = owners.groups.find((group) => group.id === args.id);
        if (found === undefined) { throw new Error('no such group'); }
        return found;
      })),
      deleteGroup: fakeCaller<'deleteContextGroup'>((args) => answer(() => {
        const items = owners.groups.find((group) => group.id === args.id)?.items ?? 0;
        if (args.dryRun !== true) { owners.groups = owners.groups.filter((group) => group.id !== args.id); }
        return { removed: args.dryRun !== true, groups: 1, items, sources: 0, resources: 0 };
      })),
      edit: fakeCaller<'editContext'>((args) => answer(() => ({ name: args.name, applied: true }))),
      move: fakeCaller<'moveContext'>((args) => answer(() => owners.move(args.names, args.group))),
      setOwner: fakeCaller<'setContextOwner'>((args) => answer(() => ({ changed: [], proposed: args.names.map((name) => ({ name, proposal: ContextProposalId.parse('cpr_owner1') })), skipped: [] }))),
      history: fakeCaller<'contextHistory'>((query) => answer(() => sampleHistory(query.name))),
      revert: fakeCaller<'revertContext'>((args) => answer(() => ({ name: args.name, applied: true }))),
      proposals: fakeCaller<'contextProposals'>((query) => answer(() => owners.page(query))),
      decide: fakeCaller<'decideProposals'>((args) => answer(() => owners.decide(args))),
      sweep: fakeCaller<'sweepContext'>((args) => answer(() => owners.sweep(args.groups))),
      exportGroup: fakeCaller<'exportContextGroup'>(() => answer(() => ({ files: [{ path: 'lunch.md', text: '---\nkey: lunch\n---\nLunch is at noon.\n' }] }))),
      importGroup: fakeCaller<'importContextGroup'>((args) => answer(() => ({ created: args.files.map(() => QualifiedName.parse('memory/imported-1')), updated: [], proposed: [], skipped: [] }))),
    },
  };
}

/** The context store on fakes. */
export function fakeContext(graph = fixtureGraph(), who?: ReviewWho) {
  const { api, state, plans, owners } = fakeContextApi(graph, who);
  const events = fakeContextEvents();
  const context = new ContextStore({ api, events: events.events });
  return { context, api, state, events, plans, owners };
}

/** The insight store on the insight double (`InsightDouble`), its trace steps through a channel a test pushes into. */
export function fakeInsight(now: () => number = Date.now) {
  const double = new InsightDouble(now);
  const listeners = new Set<(trace: ContextTraceId, step: TraceStep) => void>();
  const emit = (trace: ContextTraceId, step: TraceStep): void => { for (const listener of listeners) { listener(trace, step); } };
  const api = {
    trace: fakeCaller<'traceContext'>((args) => answer(() => double.test(args ?? {}, emit))),
    traces: fakeCaller<'contextTraces'>(() => answer(() => double.list())),
    traceOne: fakeCaller<'contextTrace'>((args) => answer(() => double.one(args.id))),
    costs: fakeCaller<'contextCosts'>((args) => answer(() => double.costs(args))),
    activity: fakeCaller<'contextActivity'>(() => answer(() => double.activity())),
    health: fakeCaller<'contextHealth'>(() => answer(() => double.health())),
    usage: fakeCaller<'contextUsage'>((args) => answer(() => ({ items: double.usage(args.names) }))),
    vote: fakeCaller<'voteAnswer'>((args) => answer(() => ({ id: ContextFeedbackId.parse('cfb_new'), items: args.vote === 'down' ? [QualifiedName.parse('memory/holiday-pay')] : [] }))),
    feedback: fakeCaller<'contextFeedback'>(() => answer(() => ({ items: double.feedback }))),
    feedbackReviewed: fakeCaller<'feedbackReviewed'>(() => answer(() => ({ ok: true }))),
    tests: fakeCaller<'contextTests'>(() => answer(() => ({ tests: double.tests }))),
    saveTest: fakeCaller<'saveContextTest'>((args) => answer(() => {
      const made = { id: ContextTestId.parse(`ctq_${String(double.tests.length + 1)}`), group: args.group, question: args.question, expected: args.expected, by: IDS.actor.parse('act_admin'), createdAt: now() };
      double.tests.push(made);
      return made;
    })),
    removeTest: fakeCaller<'removeContextTest'>(() => answer(() => ({ removed: true }))),
    runTests: fakeCaller<'runContextTests'>(() => answer(() => ({ tests: double.tests }))),
    contributors: fakeCaller<'contextContributors'>(() => answer(() => ({ rows: [], from: now() - 90 * 86_400_000, to: now() }))),
    dataset: fakeCaller<'exportContextDataset'>(() => answer(() => ({ jsonl: '{"name":"memory/holiday-pay"}\n', items: 1 }))),
    setBudget: fakeCaller<'setContextBudget'>((args) => answer(() => {
      if (args.maxCost > 10) { throw new ApiError(409, 'OVER_BUDGET', `${args.maxCost.toFixed(2)} is more than the hub budget of $10.00.`); }
      return { rule: { id: IDS.budget.parse('bgt_new'), target: { scope: 'contextGroup' as const, group: args.group }, period: { window: (args.days ?? 30) * 86_400_000 }, maxCost: args.maxCost, onLimit: args.onLimit ?? 'ask', setBy: IDS.actor.parse('act_admin') } };
    })),
    clearBudget: fakeCaller<'clearContextBudget'>(() => answer(() => ({ removed: true }))),
    prefs: fakeCaller<'contextPrefs'>(() => answer(() => ({ ...double.prefs }))),
    setPrefs: fakeCaller<'setContextPrefs'>((args) => answer(() => { double.prefs = { ...args }; return { ...args }; })),
  };
  const insight = new ContextInsightStore({ api, events: (listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; } });
  return { insight, api, double };
}
