/**
 * The hub's own renderers, built into the app (the hub has no client build of its own): result renderers for the plan
 * fns, so a plan made in a chat shows as its card (answered · open · decisions to make now, Open, Plan deeper). Their
 * `system` is the hub's client, so a card runs hub fns (`system.run.plan_expand`) in its chat like any renderer.
 */
import { client, hub } from '@fnloom/sdk';
import PlanExpandResult from '../../context/components/plans/PlanExpandResult.vue';
import PlanResult from '../../context/components/plans/PlanResult.vue';

/** The hub's client module. */
export const HUB_CLIENT = client(hub, { results: { fns: { plan: PlanResult, plan_expand: PlanExpandResult } } });
