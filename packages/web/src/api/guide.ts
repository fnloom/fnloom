/** Callers for the Setup guide and the tours: what the hub is set up with, and the person's own progress. */
import type { Hub } from './client.ts';

/** Make the guide callers. */
export function guideApi(hub: Hub) {
  return {
    guideFacts: hub.caller('guideFacts'),
    myGuide: hub.caller('myGuide', { dedupe: true }),
    setMyGuide: hub.caller('setMyGuide'),
  };
}

/** The guide callers. */
export type GuideApi = ReturnType<typeof guideApi>;
