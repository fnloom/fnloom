/**
 * The context plans slice, for the Context page and a plan's card: the plans list, one plan
 * as it is now (or as markdown), answering one, what the research form may offer (`planResearchChoices`), and a plan's
 * people-only notes for its viewer (`planNotes`: never read by a model); for
 * admins, the plan agent's settings (`planAgent`, `setPlanAgent`: what `hub/plan_agent_get` and `_set` run). Each runs the operation its hub fn runs (`hub/ctx_plan_get`,
 * `hub/ctx_answer`), as the signed-in person, so the page, the card and the chat never do different things. Everyone
 * signed in may (everyone who can see context). Answering changes the plan run's saved result, which every chat
 * showing the plan hears.
 */
import { plugin } from '@ayepi/plugin';
import { contextPlanSlice } from '@fnloom/core';
import type { HubServices } from '../../boot/index.ts';
import { planResearchOf } from '../../boot/plan-research.ts';
import type { FullHandlers } from './access.ts';
import type { authPlugin } from './auth.ts';

/** The context plans plugin. */
export function contextPlansPlugin(hub: HubServices, auth: ReturnType<typeof authPlugin>) {
  return plugin({ name: 'web.contextPlans', spec: contextPlanSlice, requires: [auth] })
    .handlers((): FullHandlers<typeof contextPlanSlice> => {
      const plans = () => hub.resources.questions.plans;
      return {
        contextPlans: ({ data, user }) => plans().list(data, { actor: user.id }),
        contextPlan: ({ data, user }) => plans().get(data, { actor: user.id }),
        answerPlan: ({ data, user }) => plans().answer(data, { actor: user.id }),
        planResearchChoices: ({ user }) => planResearchOf(hub).choices(user.id),
        // people only: the plan viewer's notes, never offered to a model
        planNotes: ({ data, user }) => hub.resources.questions.knobs.notesView(data.run, { actor: user.id }),
        planAgent: () => hub.resources.questions.planAgent.view(),
        setPlanAgent: ({ data, user }) => hub.resources.questions.planAgent.set(data, user.id),
      };
    });
}
