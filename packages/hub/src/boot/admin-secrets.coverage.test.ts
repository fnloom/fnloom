/**
 * Which args of the admin fns are sealed, over a rig's real secret vault: a system named badly or unknown gets its
 * whole config sealed; a pairing's config follows its system's declared secret fields, else what it said of itself
 * while waiting, else the whole config; a provider's keys are sealed wherever its kind keeps them; and sealed values
 * inside lists come back on unseal.
 */
import { ActorId, mintId, QualifiedName, SystemName, type Json, type Manifest, type PairingId, type RunId } from '@fnloom/core';
import { describe, expect, it } from 'vitest';
import { rig, testManifest } from '../api/testing/rig.ts';
import { AdminArgSecrets } from './admin-secrets.ts';

const ADMIN = ActorId.parse('act_admin');
const FS = SystemName.parse('fs');

/** The sealer over a rig whose catalog knows `manifests`. */
async function sealer(manifests: Manifest[] = []) {
  const r = await rig({ catalog: { manifest: (name) => Promise.resolve(manifests.find((one) => one.name === name)) } });
  const secrets = new AdminArgSecrets(r.hub);
  const seal = async (fn: string, args: Json): Promise<{ run: RunId; args: Json; invalid?: unknown }> => {
    const run = mintId('run');
    return { run, ...(await secrets.seal({ run, fn: QualifiedName.parse(fn), args, owner: ADMIN })) };
  };
  return { r, secrets, seal };
}

/** The paths of the sealed values in some args. */
function sealedPaths(value: Json, at = ''): string[] {
  if (value === null || typeof value !== 'object') return [];
  if (!Array.isArray(value) && typeof value['$secret'] === 'string') return [at];
  return Object.entries(value).flatMap(([key, item]) => sealedPaths(item, at === '' ? key : `${at}.${key}`));
}

describe('sealing the admin fns\' secrets', () => {
  it('seals a badly named system\'s whole config', async () => {
    const { seal } = await sealer();
    const sealed = await seal('hub/configure_system', { system: 'Not A Name!', config: { token: 't', root: '/x' } });
    expect(sealedPaths(sealed.args)).toEqual(['config']);
  });

  it('seals a pairing\'s config by its system\'s declared fields, else what it said while waiting, else the whole config', async () => {
    const declared = testManifest(FS, { configSecrets: ['token'] });
    const { r, seal } = await sealer([declared]);
    const pairing = async (name: string, configSecrets?: string[]): Promise<PairingId> => {
      const id = mintId('pairing');
      await r.store.table('pairings').insert({
        id, name: SystemName.parse(name), keyFingerprint: 'f', publicKey: 'k', version: '1', address: 'a', method: 'code', status: 'pending', createdAt: 1, expiresAt: 2,
        ...(configSecrets === undefined ? {} : { configSecrets }),
      });
      return id;
    };
    const config = { token: 't', password: 'p', root: '/x' };
    expect(sealedPaths((await seal('hub/approve_pairing', { pairing: await pairing('fs'), config })).args)).toEqual(['config.token']);
    expect(sealedPaths((await seal('hub/approve_pairing', { pairing: await pairing('mail', ['password']), config })).args)).toEqual(['config.password']);
    expect(sealedPaths((await seal('hub/approve_pairing', { pairing: await pairing('mail'), config })).args)).toEqual(['config']);
    expect(sealedPaths((await seal('hub/approve_pairing', { pairing: mintId('pairing'), config })).args)).toEqual(['config']);
    expect(sealedPaths((await seal('hub/approve_pairing', { pairing: 'not a pairing', config })).args)).toEqual(['config']);
  });

  it('seals a provider\'s keys wherever its kind keeps them, and unseals them for its own run', async () => {
    const { secrets, seal } = await sealer();
    const args = { provider: 'openai', apiKey: 'sk-1', auth: { secretAccessKey: 'aws-2', region: 'us' }, models: ['a', 'b'] };
    const sealed = await seal('hub/configure_provider', args);
    expect(sealedPaths(sealed.args).sort()).toEqual(['apiKey', 'auth.secretAccessKey']);
    expect(JSON.stringify(sealed.args)).not.toContain('sk-1');
    expect(await secrets.unseal({ id: sealed.run, fn: QualifiedName.parse('hub/configure_provider'), args: sealed.args })).toEqual(args);
    // another run can't reveal them
    expect(await secrets.unseal({ id: mintId('run'), fn: QualifiedName.parse('hub/configure_provider'), args: sealed.args })).toEqual(sealed.args);
  });

  it('unseals sealed values inside lists', async () => {
    const { secrets, seal } = await sealer();
    const sealed = await seal('hub/test_provider', { provider: 'openai', apiKey: 'sk-9' });
    const listed: Json = { items: [sealed.args, 'plain', 3] };
    expect(await secrets.unseal({ id: sealed.run, fn: QualifiedName.parse('hub/test_provider'), args: listed })).toEqual({ items: [{ provider: 'openai', apiKey: 'sk-9' }, 'plain', 3] });
    await secrets.release({ id: sealed.run, fn: QualifiedName.parse('hub/test_provider'), args: listed });
  });

  it('leaves the args of fns that carry no secrets as they are', async () => {
    const { secrets, seal } = await sealer();
    const args = { name: 'x', apiKey: 'not one' };
    expect((await seal('hub/remember', args)).args).toEqual(args);
    expect(await secrets.unseal({ id: mintId('run'), fn: QualifiedName.parse('hub/remember'), args })).toEqual(args);
  });
});
