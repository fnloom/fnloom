/** Guide facts for tests and the mock hub: a fresh hub (nothing set up) and one with everything set up. */
import { SystemName, type GuideFacts, type GuideSystem } from '@fnloom/core';

/** A system as the guide shows it. */
export function guideSystem(name: string, fields: Partial<GuideSystem> = {}): GuideSystem {
  return { name: SystemName.parse(name), description: `The ${name} system.`, status: 'connected', stage: 'live', needsConfig: false, version: '0.11.0', ...fields };
}

/** A new hub, as its admin sees it: the systems it starts with, no provider, no search by meaning, nothing of theirs. */
export function freshFacts(fields: Partial<GuideFacts> = {}): GuideFacts {
  return {
    admin: true,
    models: { ready: false, providers: 0, models: 0, chatRole: false },
    meaning: { ready: false, building: false, options: 0 },
    systems: { live: 4, installed: ['fs', 'input', 'code', 'schedule'].map((name) => guideSystem(name)), pairing: 0 },
    context: { sources: 0, mine: 0 },
    fns: { total: 24, mine: 0 },
    connections: { offered: 1, connected: 0 },
    chats: 0,
    people: 1,
    ...fields,
  };
}

/** A hub with every step set up. */
export function readyFacts(fields: Partial<GuideFacts> = {}): GuideFacts {
  return freshFacts({
    models: { ready: true, providers: 1, models: 120, chatRole: true },
    meaning: { ready: true, building: false, options: 2 },
    systems: { live: 6, installed: ['fs', 'input', 'code', 'schedule', 'web', 'database'].map((name) => guideSystem(name)), pairing: 0 },
    context: { sources: 1, mine: 3 },
    fns: { total: 40, mine: 2 },
    connections: { offered: 1, connected: 1 },
    chats: 5,
    ...fields,
  });
}
