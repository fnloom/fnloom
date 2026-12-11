/**
 * `hub/notify_me`: a chat's agent notifies the chat's people (`chat/notify-me.ts`, `core/notify-me.ts`). It needs no
 * card: it changes nothing and reaches only the chat's own people (`TELLS_PERSON_TAG`), so it runs unless a policy asks
 * (the person's own "always ask" for it, an admin's rule); auto mode lets it go without its classifier; a Read-only
 * chat can't call it. What the admin or the person turned off is refused with words the agent passes on.
 */
import { hub as hubContract } from '@fnloom/sdk';
import { fnError, RunRefused } from '../execution/errors.ts';
import type { HubFns } from '../execution/executors.ts';
import { NotifyMeRefused, NotifyMeService } from '../chat/notify-me.ts';
import type { HubServices } from './index.ts';

/** One service per hub: its state is all in the store, so the fn and the web API share it. */
const services = new WeakMap<HubServices, NotifyMeService>();

/** The hub's notice service. */
export function notifyMeOf(hub: HubServices): NotifyMeService {
  let service = services.get(hub);
  if (service === undefined) {
    service = new NotifyMeService({
      store: () => hub.store, clock: () => hub.clock(), notifications: () => hub.chat.notifications, turns: () => hub.chat.turns,
      seesUri: async (user, uri) => (await hub.access.scope(user)).seesUri(uri),
      presign: (ref, name, ttl) => hub.api.content.presignDownload(ref, name, ttl),
      bus: () => hub.bus, log: hub.log,
    });
    services.set(hub, service);
  }
  return service;
}

/** Register `hub/notify_me`. */
export function registerNotifyMeFn(fns: HubFns, service: () => NotifyMeService): void {
  fns.register(hubContract.fns.notify_me, async (args, ctx) => {
    const run = ctx.request.run;
    try {
      return await service().send({ id: run.id, session: run.session, user: run.user }, args);
    } catch (error) {
      // the model reads why, and tells the person in the chat instead
      if (error instanceof NotifyMeRefused) throw new RunRefused(fnError('caller', error.message, `notify-me-${error.code}`));
      throw error;
    }
  });
}
