/**
 * The context pages' callers, made once from the one hub client: every context item (filtered, page by page), one
 * item with its links both ways and its text, writing, changing and forgetting memory, drawing and removing links, making
 * context from a resource, and context as questions (an item's metadata and history, statuses in bulk, Review, the
 * setting). Stores receive only the callers they use (`Pick<ContextApi, …>`), so tests hand them fakes. Live changes
 * come through `ContextEvents`.
 */
import type { QualifiedName } from '@fnloom/core';
import type { Hub } from '../../api/client.ts';
import type { UserEvents } from '../../api/notifications.ts';

/** Make the context callers. */
export function contextApi(hub: Hub) {
  return {
    /** The list's pages; a newer first page (a filter changed) supersedes one still on its way. */
    list: hub.caller('contexts', { lastOnly: true }),
    item: hub.caller('contextItem', { dedupe: true }),
    remember: hub.caller('remember'),
    updateMemory: hub.caller('updateMemory'),
    forget: hub.caller('forget'),
    link: hub.caller('linkContext'),
    unlink: hub.caller('unlinkContext'),
    fromResource: hub.caller('contextFromResource'),
    /** How many items have each status (and each asker), for the list's filter counts. */
    values: hub.caller('listValues'),
    // context as questions: an item's metadata and status history, statuses in bulk, the Review queue and its actions, and the admin's setting
    metadata: hub.caller('contextMetadata', { dedupe: true }),
    setStatus: hub.caller('setContextStatus'),
    review: hub.caller('contextReview', { lastOnly: true }),
    merge: hub.caller('mergeContext'),
    notDuplicate: hub.caller('notDuplicate'),
    reextract: hub.caller('reextractContext'),
    newStatus: hub.caller('newContextStatus'),
    setNewStatus: hub.caller('setNewContextStatus'),
    // context owners: the group tree and its rules, edits, moves and owners, history, proposals, the sweep, export and import
    groups: hub.caller('contextGroups', { dedupe: true }),
    addGroup: hub.caller('addContextGroup'),
    updateGroup: hub.caller('updateContextGroup'),
    removeGroup: hub.caller('removeContextGroup'),
    switchGroup: hub.caller('switchContextGroup'),
    deleteGroup: hub.caller('deleteContextGroup'),
    edit: hub.caller('editContext'),
    move: hub.caller('moveContext'),
    setOwner: hub.caller('setContextOwner'),
    history: hub.caller('contextHistory', { dedupe: true }),
    revert: hub.caller('revertContext'),
    proposals: hub.caller('contextProposals'),
    decide: hub.caller('decideProposals'),
    sweep: hub.caller('sweepContext'),
    exportGroup: hub.caller('exportContextGroup'),
    importGroup: hub.caller('importContextGroup'),
    // plans (`hub/ctx_plan`): the list, one plan as it is now (or as markdown), answering one, and searching within one
    plans: hub.caller('contextPlans', { lastOnly: true }),
    plan: hub.caller('contextPlan'),
    answerPlan: hub.caller('answerPlan'),
    // research (`hub/ctx_plan_research`): what its form may offer; the plan agent's settings (admins)
    researchChoices: hub.caller('planResearchChoices', { dedupe: true }),
    planNotes: hub.caller('planNotes', { lastOnly: true }),
    planAgent: hub.caller('planAgent'),
    setPlanAgent: hub.caller('setPlanAgent'),
    /** A search within one plan's context (`{ plan }`: its questions, what it found and added, what it relies on, its summary). */
    searchPlan: hub.caller('searchFns', { lastOnly: true }),
  };
}

/** The context callers. */
export type ContextApi = ReturnType<typeof contextApi>;

/** Listen to context changes (an item written, forgotten or linked); returns the function that stops listening. */
export type ContextEvents = (listener: (name: QualifiedName) => void) => () => void;

/** Context changes from the user's live events (the hub's `user` channel). */
export function contextEvents(events: UserEvents): ContextEvents {
  return (listener) => events((event) => { if (event.type === 'context') { listener(event.name); } });
}
