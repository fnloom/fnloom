/**
 * A connection's peer and ref (`connections.ts`): a system on link protocol 2 or newer is called through its own peer,
 * an older one through a peer that shows the same connection state; a connection's ref is its system and instance.
 */
import type { Peer } from '@ayepi/core';
import { InstanceName, LINK_TOLERANT_PROTOCOL, SystemName, type SystemLinkSpec } from '@fnloom/core';
import { describe, expect, it } from 'vitest';
import { fake } from '../api/testing/rig.ts';
import { protocolPeer, refOf } from './connections.ts';

describe('a connection’s peer by link protocol', () => {
  const signal = new AbortController().signal;
  const on = (): (() => void) => () => undefined;
  const peer = fake<Peer<SystemLinkSpec>>('peer', { conn: fake('conn'), open: true, signal, on });

  it('is the peer itself from the tolerant protocol on', () => {
    expect(protocolPeer(peer, LINK_TOLERANT_PROTOCOL)).toBe(peer);
  });

  it('shows the same connection, state and listeners for an older system', () => {
    const older = protocolPeer(peer, 1);
    expect(older).not.toBe(peer);
    expect(older.conn).toBe(peer.conn);
    expect(older.open).toBe(true);
    expect(older.signal).toBe(signal);
    expect(older.on).toBe(on);
  });
});

describe('a connection’s ref', () => {
  it('is its system and instance, nothing else', () => {
    const ref = refOf({ system: SystemName.parse('shop'), instance: InstanceName.parse('laptop') });
    expect(ref).toEqual({ system: 'shop', instance: 'laptop' });
  });
});
