/**
 * Fleet routing: which instance of a system runs a call. A system with one connected instance (or none) needs no
 * choice. With several, the pick is, in order: an explicit `on`; the instance serving a resource URI found in the
 * args (`file://laptop/…`); the session's pinned instance (`/on laptop`); the system's default instance when it is
 * connected. With none connected, the call goes to the system's default instance (`InstanceKeeper.defaultOf`). Otherwise the call is refused as invalid input naming the choices, which an agent retries with `on`.
 *
 * A call in a chat follows the chat's instance choice (`Session.instances`, `core/records/chat-instances.ts`) first: an
 * instance the chat turned off is never picked and a call naming it (in `on`, or a resource URI of it in the args) is
 * refused; the only instance the chat uses takes the call (waited for when away); with several on, `on` picks among
 * them. A chat that hasn't chosen, with several instances connected, never has one picked for it: not by `on` from the
 * agent, not the default, not `main`. Only a resource URI in the args (the person's own file) places such a call, or a
 * system's own run forwarding with `on` to the instance that holds what it is about (`RouteAsk.fromFleet`: the
 * database the person named); anything else is refused, telling the agent to ask the person (`hub/chat_instances`) with each instance's
 * description and roots.
 * A fn's own routing comes first (build 5): `instance` always goes to that instance; `any` takes the first of `on`, the
 * pin, the default instance and any connected one, and is never refused as ambiguous; `replicas` goes to the least
 * busy of the system's worker replicas (connections whose hello said `role: 'worker'`), else as `any`. Worker
 * replicas are never picked for anything else.
 */
import {
  MAIN_INSTANCE, ResourceUri, instanceDescription, type InstanceName, type InstanceRef, type InvalidInput, type Json, type SessionId, type SessionInstances, type SystemName,
} from '@fnloom/core';
import { hub } from '@fnloom/sdk';
import type { HubStore } from '../store/index.ts';
import type { InstancePin, InstanceRouter, LinkService, ResourceRouter, RouteAsk } from './index.ts';
import type { InstanceKeeper } from './status.ts';

/** How long a call routed to a replica counts against it, at most (most heavy calls end well within it). */
const REPLICA_HOLD = 30_000;

/** The most strings of a call's args looked at for resource URIs. */
const MAX_URIS = 64;

/** Every string in a JSON value that is a resource URI, depth first, up to `limit`. */
export function urisIn(value: Json, limit = MAX_URIS): ResourceUri[] {
  const out: ResourceUri[] = [];
  const walk = (node: Json): void => {
    if (out.length >= limit) { return; }
    if (typeof node === 'string') {
      const uri = ResourceUri.safeParse(node);
      if (uri.success) { out.push(uri.data); }
      return;
    }
    if (Array.isArray(node)) { node.forEach(walk); return; }
    if (node !== null && typeof node === 'object') { Object.values(node).forEach(walk); }
  };
  walk(value);
  return out;
}

/** The instance a URI's authority names (`file://laptop/x` → `laptop`), when it is one of `choices`. */
export function authorityInstance(uri: string, choices: readonly InstanceName[]): InstanceName | undefined {
  const host = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]*)/i.exec(uri)?.[1]?.toLowerCase();
  return host === undefined || host === '' ? undefined : choices.find((choice) => choice === host);
}

/** The refusal for a fleet call that names no instance. */
export function ambiguous(system: SystemName, choices: readonly InstanceName[], asked?: InstanceName): InvalidInput {
  const say = choices.map((c) => `on=${c}`).join(' or ');
  const message = asked === undefined ? `${system} has several machines: say ${say}` : `${system} has no connected instance ${asked}: say ${say}`;
  return { source: 'validation', problems: [{ path: 'on', message }] };
}

/** One instance in a refusal: its name, then what it is (its description, else its machine and roots). */
export interface DescribedInstance {
  readonly name: InstanceName;
  readonly description: string;
}

/** The refusal for a call in a chat that hasn't chosen among several connected instances: ask the person. */
export function askPerson(system: SystemName, instances: readonly DescribedInstance[]): InvalidInput {
  const listed = instances.map((one) => `${one.name}: ${one.description}`).join(' ');
  const message = `${system} has several machines and this chat hasn't chosen which to use, so don't pick one yourself (not the first, not main): ask the person with ${hub.fns.chat_instances.name}, proposing the one that fits what they asked, or ask them in words; they can also turn machines on and off in the chat's settings. The machines: ${listed}`;
  return { source: 'validation', problems: [{ path: 'on', message }] };
}

/** The refusal for a call naming an instance the chat turned off. */
export function turnedOff(system: SystemName, asked: InstanceName, on: readonly InstanceName[]): InvalidInput {
  const say = on.length === 0 ? '' : ` It uses ${on.map((c) => `on=${c}`).join(' or ')}.`;
  const message = `${system} ${asked} is turned off in this chat: don't use it unless the person turns it on in the chat's settings or picks it with ${hub.fns.chat_instances.name}.${say}`;
  return { source: 'validation', problems: [{ path: 'on', message }] };
}

/** The refusal for a call to an instance an admin turned off for the whole hub. */
export function adminOff(system: SystemName, asked: InstanceName, on: readonly InstanceName[]): InvalidInput {
  const say = on.length === 0 ? '' : ` Use ${on.map((c) => `on=${c}`).join(' or ')}.`;
  const message = `${system} ${asked} is turned off by an admin, so nothing can use it until an admin turns it on (Admin › Systems).${say}`;
  return { source: 'validation', problems: [{ path: 'on', message }] };
}

/** Routes calls across a fleet's connected instances. */
export class FleetRouter implements InstanceRouter {
  readonly #links: LinkService;
  readonly #resources: Pick<ResourceRouter, 'route' | 'roots'>;
  readonly #store: HubStore;
  readonly #instances: Pick<InstanceKeeper, 'defaultOf'> & Partial<Pick<InstanceKeeper, 'isOff'>>;
  /** Each session's pinned instance per system. */
  readonly #pins = new Map<SessionId, Map<SystemName, InstanceName>>();

  constructor(options: { links: LinkService; resources: Pick<ResourceRouter, 'route' | 'roots'>; store: HubStore; instances: Pick<InstanceKeeper, 'defaultOf'> & Partial<Pick<InstanceKeeper, 'isOff'>> }) {
    this.#links = options.links;
    this.#resources = options.resources;
    this.#store = options.store;
    this.#instances = options.instances;
  }

  /** The system's instances connected now, but those an admin turned off. */
  connected(system: SystemName): readonly InstanceName[] {
    return this.#links.connections(system).filter((c) => c.role !== 'worker' && !this.#off(system, c.instance)).map((c) => c.instance);
  }

  /** The system's worker replicas connected now (but those an admin turned off). */
  replicas(system: SystemName): readonly InstanceName[] {
    return this.#links.connections(system).filter((c) => c.role === 'worker' && !this.#off(system, c.instance)).map((c) => c.instance);
  }

  #off(system: SystemName, instance: InstanceName): boolean {
    return this.#instances.isOff?.({ system, instance }) === true;
  }

  /** Calls picked for each replica and not yet settled (as far as the router can tell: `settled` ends one). */
  readonly #busy = new Map<string, number>();

  /** A call routed to a replica settled (its slot is free again). */
  settled(instance: InstanceRef): void {
    const key = `${instance.system}/${instance.instance}`;
    const busy = (this.#busy.get(key) ?? 0) - 1;
    if (busy > 0) this.#busy.set(key, busy); else this.#busy.delete(key);
  }

  pin(session: SessionId, pin: InstancePin): void {
    const pins = this.#pins.get(session) ?? new Map<SystemName, InstanceName>();
    if (pin.instance === undefined) { pins.delete(pin.system); } else { pins.set(pin.system, pin.instance); }
    if (pins.size === 0) { this.#pins.delete(session); } else { this.#pins.set(session, pins); }
  }

  async route(input: RouteAsk): Promise<{ instance: InstanceRef } | { invalid: InvalidInput }> {
    // a call naming an instance an admin turned off is told so, not that it isn't connected
    if (input.on !== undefined && this.#off(input.system, input.on)) return { invalid: adminOff(input.system, input.on, this.connected(input.system)) };
    const routed = await this.#route(input);
    // an instance an admin turned off takes no call, whoever picked it (it would only wait for it)
    if ('instance' in routed && this.#off(routed.instance.system, routed.instance.instance)) return { invalid: adminOff(routed.instance.system, routed.instance.instance, this.connected(routed.instance.system)) };
    return routed;
  }

  async #route(input: RouteAsk): Promise<{ instance: InstanceRef } | { invalid: InvalidInput }> {
    const { system } = input;
    const choices = this.connected(system);
    const pick = (instance: InstanceName) => ({ instance: { system, instance } });
    // a call in a chat keeps to the chat's choice (a session the hub doesn't keep, as in a test, has none)
    const chat = input.session === undefined || input.routing?.to === 'replicas' ? undefined : await this.#store.table('sessions').get(input.session);
    if (chat !== undefined) return this.#inChat(input, chat.instances, choices);
    // a fn an instance owns always runs there, waiting for it like the default instance when it is away
    if (input.routing?.to === 'instance') { return pick(input.routing.instance); }
    if (input.routing?.to === 'any') { return pick(await this.#first(system, choices, input)); }
    if (input.routing?.to === 'replicas') {
      const replicas = this.replicas(system);
      if (replicas.length === 0) { return pick(await this.#first(system, choices, input)); }
      // the least busy, in turn on a tie
      let chosen = replicas[0] ?? MAIN_INSTANCE;
      let load = Infinity;
      for (const replica of replicas) {
        const busy = this.#busy.get(`${system}/${replica}`) ?? 0;
        if (busy < load) { chosen = replica; load = busy; }
      }
      this.#busy.set(`${system}/${chosen}`, load + 1);
      // a replica's count eases with time too, for calls whose end the router never hears of
      setTimeout(() => { this.settled({ system, instance: chosen }); }, REPLICA_HOLD).unref();
      return pick(chosen);
    }
    if (input.on !== undefined) { return choices.includes(input.on) || choices.length === 0 ? pick(input.on) : { invalid: ambiguous(system, choices, input.on) }; }
    const only = choices.length === 1 ? choices[0] : undefined;
    if (only !== undefined) { return pick(only); }
    // none connected: the call waits for the instance calls go to when nothing picks one
    if (choices.length === 0) { return pick(await this.#instances.defaultOf(system) ?? MAIN_INSTANCE); }
    const record = await this.#store.table('systems').get(system);
    const fromUri = this.#fromUris(system, input.args, choices);
    if (fromUri !== undefined) { return pick(fromUri); }
    const pinned = input.session === undefined ? undefined : this.#pins.get(input.session)?.get(system);
    if (pinned !== undefined && choices.includes(pinned)) { return pick(pinned); }
    if (record?.defaultInstance !== undefined && choices.includes(record.defaultInstance)) { return pick(record.defaultInstance); }
    return { invalid: ambiguous(system, choices) };
  }

  /** A call in a chat: the instances it turned on, or, with no choice and several connected, the person's to choose. */
  async #inChat(input: RouteAsk, choice: SessionInstances | undefined, connected: readonly InstanceName[]): Promise<{ instance: InstanceRef } | { invalid: InvalidInput }> {
    const { system } = input;
    const pick = (instance: InstanceName) => ({ instance: { system, instance } });
    const chosen = choice?.[system];
    const allowed = (name: InstanceName): boolean => chosen === undefined || chosen.includes(name);
    // a fn one instance owns runs only there: refused when the chat turned that one off
    if (input.routing?.to === 'instance') return allowed(input.routing.instance) ? pick(input.routing.instance) : { invalid: turnedOff(system, input.routing.instance, chosen ?? []) };
    const live = connected.filter(allowed);
    if (input.on !== undefined && !allowed(input.on)) return { invalid: turnedOff(system, input.on, chosen ?? []) };
    // a system forwarding its own run to the instance that holds what it is about (the database the person named) goes
    // there, as a resource URI places a call: the agent picked no machine
    if (input.fromFleet === true && input.on !== undefined) return pick(input.on);
    // a resource in the args served by an instance the chat turned off is not read here either
    const offUri = chosen === undefined ? undefined : this.#offUri(system, input.args, connected, allowed);
    if (offUri !== undefined) return { invalid: turnedOff(system, offUri, chosen ?? []) };
    if (chosen !== undefined) {
      // the chat's own choice: `on` among it (waited for when away), the only one, a URI's, else the person's to say
      if (input.on !== undefined) return live.includes(input.on) || live.length === 0 ? pick(input.on) : { invalid: ambiguous(system, live, input.on) };
      if (live.length === 1 && live[0] !== undefined) return pick(live[0]);
      const only = chosen.length === 1 ? chosen[0] : undefined;
      if (only !== undefined) return pick(only);
      if (live.length === 0) {
        const fallback = await this.#instances.defaultOf(system);
        return pick(fallback !== undefined && chosen.includes(fallback) ? fallback : chosen[0] ?? MAIN_INSTANCE);
      }
      const fromUri = this.#fromUris(system, input.args, live);
      if (fromUri !== undefined) return pick(fromUri);
      // a fn any instance may run takes the first the chat uses
      if (input.routing?.to === 'any') return pick(live[0] ?? MAIN_INSTANCE);
      return { invalid: ambiguous(system, live) };
    }
    // no choice: one connected (or none) needs none, as outside a chat
    if (connected.length <= 1) {
      const only = connected[0];
      if (input.on !== undefined) return connected.length === 0 || only === input.on ? pick(input.on) : { invalid: ambiguous(system, connected, input.on) };
      return pick(only ?? await this.#instances.defaultOf(system) ?? MAIN_INSTANCE);
    }
    // several and no choice: a URI in the args (the person's own file) places it; a fn any instance runs the same way
    // takes the default; anything else is the person's to choose, never the agent's `on`, the default or `main`
    const fromUri = this.#fromUris(system, input.args, connected);
    if (fromUri !== undefined) return pick(fromUri);
    if (input.routing?.to === 'any') return pick(await this.#first(system, connected, { ...input, on: undefined }));
    return { invalid: askPerson(system, await this.describe(system, connected)) };
  }

  /** Each instance with what it is (its description, else its machine and its roots), for a refusal. */
  async describe(system: SystemName, names: readonly InstanceName[]): Promise<DescribedInstance[]> {
    const rows = await Promise.all(names.map((instance) => this.#store.table('instances').get({ system, instance })));
    const live = this.#resources.roots().filter((root) => root.system === system);
    return names.map((name, i) => {
      const row = rows[i];
      const served = live.filter((root) => root.instance === name).map(({ root }) => ({ name: root.name, path: root.path ?? root.uri, ...(root.writable === undefined ? {} : { writable: root.writable }) }));
      const roots = served.length > 0 ? served : row?.roots ?? [];
      return { name, description: instanceDescription({ description: row?.description, machine: row?.machine, roots }) };
    });
  }

  /**
   * For a fn any instance may run: `on` (waited for when away, since the caller chose it), else the session's pin, the
   * default, any connected one (or the default when none is).
   */
  async #first(system: SystemName, choices: readonly InstanceName[], input: RouteAsk): Promise<InstanceName> {
    if (input.on !== undefined) { return input.on; }
    const fallback = await this.#instances.defaultOf(system) ?? MAIN_INSTANCE;
    const pinned = input.session === undefined ? undefined : this.#pins.get(input.session)?.get(system);
    const wanted = [pinned, (await this.#store.table('systems').get(system))?.defaultInstance, fallback];
    return wanted.find((name) => name !== undefined && choices.includes(name)) ?? choices[0] ?? fallback;
  }

  /** An instance of the system the chat turned off that a resource URI in the args belongs to, if any. */
  #offUri(system: SystemName, args: Json, connected: readonly InstanceName[], allowed: (name: InstanceName) => boolean): InstanceName | undefined {
    for (const uri of urisIn(args)) {
      const route = this.#resources.route(uri);
      const instance = route === undefined ? authorityInstance(uri, connected) : route.system === system ? route.instance : undefined;
      if (instance !== undefined && !allowed(instance)) return instance;
    }
    return undefined;
  }

  /** The one instance the resource URIs in the args belong to (by the root serving them, else their authority). */
  #fromUris(system: SystemName, args: Json, choices: readonly InstanceName[]): InstanceName | undefined {
    const found = new Set<InstanceName>();
    for (const uri of urisIn(args)) {
      const route = this.#resources.route(uri);
      const instance = route?.system === system ? route.instance : authorityInstance(uri, choices);
      if (instance !== undefined && choices.includes(instance)) { found.add(instance); }
    }
    return found.size === 1 ? [...found][0] : undefined;
  }
}
