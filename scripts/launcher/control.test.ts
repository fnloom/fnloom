import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ControlRequestInput, Json } from '@fnloom/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { isVerified, readCurrent } from '../../packages/hub/src/updates/stage.ts';
import { loadControlKey, mintToken } from '../../packages/hub/src/updates/tokens.ts';
import { serveControl } from '../../packages/hub/src/updates/wire.ts';
import { LauncherControl, type HubSlot } from './control.ts';

const temp = (name: string): string => mkdtempSync(join(tmpdir(), `fnloom-${name}-`));
const closers: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of closers.splice(0)) await close(); });

/** A runtime folder for a version. */
function runtime(data: string, version: string): string {
  const path = join(data, 'runtimes', version);
  mkdirSync(path, { recursive: true });
  writeFileSync(join(path, 'runtime.json'), JSON.stringify({ format: 1, version, hub: ['{root}/hub.mjs'] }));
  writeFileSync(join(path, '.verified'), JSON.stringify({ manifestSha256: `m-${version}` }));
  return path;
}

/** An update's folder with its installer and the plan naming its hash (as the hub writes them). */
function installer(data: string, update: string, source: string, kind: 'mjs' | 'cjs' = 'mjs'): { readonly file: string } {
  const folder = join(data, 'updates', update);
  mkdirSync(folder, { recursive: true });
  const file = join(folder, 'updater.mjs');
  // a CommonJS body runs from an .mjs file through a dynamic wrapper
  writeFileSync(file, kind === 'cjs' ? `import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);\n${source}` : source);
  const sha512 = createHash('sha512').update(readFileSync(file)).digest('base64');
  writeFileSync(join(folder, 'plan.json'), JSON.stringify({ artifacts: [{ id: 'updater', name: 'updater.mjs', sha512 }] }));
  return { file };
}

/** A slot whose hubs are pretend: a version is ready unless it is in `broken`. */
function fakeSlot(broken: readonly string[] = []): HubSlot & { readonly events: string[] } {
  const events: string[] = [];
  let current: HubSlot['current'] = { version: '1.0.0', launch: undefined };
  return {
    events,
    get current() { return current; },
    controlPath: '',
    stop: () => { events.push(`stop ${current.version}`); return Promise.resolve(); },
    start: (launch, version) => { events.push(`start ${version}`); current = { version, launch }; return Promise.resolve(); },
    ready: () => Promise.resolve(!broken.includes(current.version)),
  };
}

async function launcher(slot: HubSlot) {
  const data = temp('launcher');
  const { privateKey } = loadControlKey(data);
  const logs: string[] = [];
  const records: { event: string; fields?: Record<string, unknown> }[] = [];
  const control = new LauncherControl({ data, slot, log: (event, fields) => { logs.push(event); records.push({ event, ...(fields === undefined ? {} : { fields }) }); } });
  await control.start();
  closers.push(() => control.stop());
  const token = (caps: Parameters<typeof mintToken>[1]['caps'] = ['read', 'instances', 'progress'], update = 'upd_1', hub = false, instances?: readonly string[]) => mintToken(privateKey, { update, caps, iat: Date.now(), exp: Date.now() + 60_000, hub, ...(instances === undefined ? {} : { instances }) });
  const send = async (request: Omit<ControlRequestInput, 'id' | 'token'> & { token?: string }): Promise<Json> => {
    const response = await control.handle({ id: '1', token: request.token ?? token(), command: request.command, args: request.args ?? {}, dryRun: request.dryRun ?? false, ...(request.key === undefined ? {} : { key: request.key }) });
    if (!response.ok) throw new Error(response.error.message);
    return response.result;
  };
  return { control, data, token, send, logs, records };
}

describe('the launcher control', () => {
  it('stops the old hub, starts the new runtime and keeps it once it is ready, then makes it current', async () => {
    const slot = fakeSlot();
    const { data, send } = await launcher(slot);
    const path = runtime(data, '1.1.0');
    expect(await send({ command: 'instance.start', args: { runtime: path, version: '1.1.0', start: 10, ready: 10 }, key: 'k1' })).toEqual({ ok: true, version: '1.1.0' });
    expect(slot.events).toEqual(['stop 1.0.0', 'start 1.1.0']);
    // the same key answers again without a second swap
    await send({ command: 'instance.start', args: { runtime: path, version: '1.1.0' }, key: 'k1' });
    expect(slot.events).toHaveLength(2);
    expect(await send({ command: 'runtime.current', args: { version: '1.1.0' } })).toEqual({ version: '1.1.0' });
    expect(readCurrent(data)).toMatchObject({ version: '1.1.0', manifestSha256: 'm-1.1.0', previous: { version: '1.0.0', path: '' } });
    expect(await send({ command: 'launcher.instances' })).toEqual([{ id: 'active', version: '1.1.0', control: '', role: 'active' }]);
    expect(await send({ command: 'instance.ready' })).toEqual({ ready: true });
  });

  it('starts the old one again by itself when the new one is not ready', async () => {
    const slot = fakeSlot(['1.1.0']);
    const { data, send } = await launcher(slot);
    const result = await send({ command: 'instance.start', args: { runtime: runtime(data, '1.1.0'), version: '1.1.0', start: 10, ready: 10 } });
    expect(result).toMatchObject({ ok: false, restored: true });
    expect(slot.events).toEqual(['stop 1.0.0', 'start 1.1.0', 'stop 1.1.0', 'start 1.0.0']);
    expect(slot.current.version).toBe('1.0.0');
    await expect(send({ command: 'runtime.current', args: { version: '1.1.0' } })).rejects.toThrow("isn't the version running");
  });

  it('goes back to the runtime before and tells the hub', async () => {
    const slot = fakeSlot();
    const { data, send, token } = await launcher(slot);
    const path = runtime(data, '1.1.0');
    await send({ command: 'instance.start', args: { runtime: path, version: '1.1.0', start: 10, ready: 10 } });
    await send({ command: 'runtime.current', args: { version: '1.1.0' } });
    const told: string[] = [];
    const hub = await serveControl(join(data, 'run', 'h.sock').length < 100 && process.platform !== 'win32' ? join(data, 'run', 'h.sock') : `\\\\.\\pipe\\fnloom-lt-${String(Date.now())}`, (request) => {
      told.push(`${request.command} ${JSON.stringify(request.args)}`);
      return Promise.resolve({ id: request.id, ok: true, result: null });
    });
    closers.push(() => hub.close());
    Object.defineProperty(slot, 'controlPath', { value: hub.address });
    // an installer's token may not ask to go back; the hub's own may
    await expect(send({ command: 'runtime.rollback', token: token(['read', 'instances', 'progress'], 'upd_back') })).rejects.toThrow('only the hub');
    // answered at once; the swap goes on and the hub it starts is told how it ended
    expect(await send({ command: 'runtime.rollback', token: token(['read', 'instances', 'progress'], 'upd_back', true) })).toEqual({ started: true, version: '1.0.0' });
    for (let i = 0; i < 100 && told.length === 0; i += 1) await new Promise((resolve) => setTimeout(resolve, 20));
    expect(slot.current.launch).toBeUndefined();
    expect(readCurrent(data)?.version).toBe('1.0.0');
    expect(told[0]).toContain('update.finish');
  });

  it('goes back to a staged runtime and keeps it verified, so the next start runs it again', async () => {
    const slot = fakeSlot();
    const { data, send, token } = await launcher(slot);
    for (const version of ['1.1.0', '1.2.0']) {
      await send({ command: 'instance.start', args: { runtime: runtime(data, version), version, start: 10, ready: 10 } });
      await send({ command: 'runtime.current', args: { version } });
    }
    expect(readCurrent(data)?.previous?.version).toBe('1.1.0');
    expect(await send({ command: 'runtime.rollback', token: token(['read', 'instances', 'progress'], 'upd_b2', true) })).toEqual({ started: true, version: '1.1.0' });
    for (let i = 0; i < 100 && readCurrent(data)?.version !== '1.1.0'; i += 1) await new Promise((resolve) => setTimeout(resolve, 20));
    expect(readCurrent(data)).toMatchObject({ version: '1.1.0', manifestSha256: 'm-1.1.0', previous: { version: '1.2.0' } });
    expect(isVerified(join(data, 'runtimes', '1.1.0'), readCurrent(data)?.manifestSha256 ?? '')).toBe(true);
  });

  it('refuses tokens it did not get, capabilities a token lacks, unknown commands, and a dry run only describes', async () => {
    const { send, token } = await launcher(fakeSlot());
    await expect(send({ command: 'instance.stop', token: 'x.y' })).rejects.toThrow('not signed');
    await expect(send({ command: 'instance.stop', token: token(['read']) })).rejects.toThrow('may not');
    await expect(send({ command: 'facts.read' })).rejects.toThrow('no command');
    expect(await send({ command: 'instance.stop', dryRun: true })).toMatchObject({ dryRun: true, would: 'instance.stop' });
    expect(await send({ command: 'instance.stop' })).toEqual({ stopped: true });
    await expect(send({ command: 'runtime.rollback', token: token(undefined, 'upd_1', true) })).rejects.toThrow('no earlier version');
  });

  it("lets a token touch only the hubs it names, or its own handover's", async () => {
    const { send, token } = await launcher(fakeSlot());
    const mine = token(['read', 'instances', 'frontdoor'], 'upd_1', false, []);
    await expect(send({ command: 'instance.stop', args: { id: 'inst_other' }, token: mine })).rejects.toThrow('may not touch the hub inst_other');
    await expect(send({ command: 'frontdoor.switch', args: { to: 'inst_other' }, token: mine })).rejects.toThrow('may not touch');
    await expect(send({ command: 'instance.activate', args: { id: 'inst_other' }, token: mine })).rejects.toThrow('may not touch');
    // the one it names, and the active hub (no id), it may
    expect(await send({ command: 'instance.stop', args: { id: 'inst_7' }, token: token(['read', 'instances'], 'upd_1', false, ['inst_7']) })).toEqual({ stopped: true });
    expect(await send({ command: 'instance.stop', token: mine })).toEqual({ stopped: true });
  });

  it('starts only its own hub or a runtime verified in the data folder, at the version it says', async () => {
    const slot = fakeSlot();
    const { data, send } = await launcher(slot);
    // a folder elsewhere, even one that looks like a runtime
    const elsewhere = runtime(temp('elsewhere'), '1.1.0');
    await expect(send({ command: 'instance.start', args: { runtime: elsewhere, version: '1.1.0' } })).rejects.toThrow('only a runtime staged in');
    // in the right place but never verified
    const unverified = runtime(data, '1.2.0');
    rmSync(join(unverified, '.verified'));
    await expect(send({ command: 'instance.start', args: { runtime: unverified, version: '1.2.0' } })).rejects.toThrow("wasn't verified");
    // its own hub is only its own version
    await expect(send({ command: 'instance.start', args: { runtime: '', version: '9.9.9' } })).rejects.toThrow("own hub is 1.0.0");
    expect(slot.events).toEqual([]);
  });

  it('answers a swap whose way back fails too, saying the old one was not started again', async () => {
    const slot = fakeSlot(['1.1.0']);
    let starts = 0;
    const start = slot.start.bind(slot);
    Object.defineProperty(slot, 'start', { value: (launch: Parameters<HubSlot['start']>[0], version: string) => { starts += 1; return starts === 2 ? Promise.reject(new Error('port in use')) : start(launch, version); } });
    const { data, send, logs } = await launcher(slot);
    expect(await send({ command: 'instance.start', args: { runtime: runtime(data, '1.1.0'), version: '1.1.0', start: 10, ready: 10 } })).toMatchObject({ ok: false, restored: false });
    expect(logs).toContain('launcher.swap.restore.failed');
  });

  it('runs an installer only when its file is the one the plan names, sandboxed, passing its commands on', async () => {
    const slot = fakeSlot();
    const { data, send, logs, control, token } = await launcher(slot);
    const { file } = installer(data, 'upd_1', `
      process.on('message', (m) => {
        if (m.type === 'fnloom.updater.start') process.send({ type: 'fnloom.control', id: 'c1', to: 'launcher', command: 'launcher.instances', args: {}, token: m.token });
        if (m.type === 'fnloom.control.result') { process.send({ type: 'fnloom.updater.done', state: m.ok ? 'done' : 'failed' }); setTimeout(() => process.exit(0), 20); }
      });
    `);
    const hub = token(['read', 'instances'], 'upd_1', true);
    const mine = token(['read', 'instances', 'progress'], 'upd_1');
    // only the hub may ask, whatever the file and hash the request names
    await expect(send({ command: 'updater.run', token: mine, args: { update: 'upd_1', token: mine } })).rejects.toThrow('only the hub');
    await expect(send({ command: 'updater.run', token: hub, args: { update: 'upd_2', token: mine } })).rejects.toThrow('another update');
    await expect(send({ command: 'updater.run', token: hub, args: { update: 'upd_1', token: token(['read'], 'upd_9') } })).rejects.toThrow("installer's token");
    // a changed file isn't run
    const original = readFileSync(file);
    writeFileSync(file, 'process.exit(3)');
    await expect(send({ command: 'updater.run', token: hub, args: { update: 'upd_1', token: mine } })).rejects.toThrow('not the one');
    writeFileSync(file, original);
    expect(await send({ command: 'updater.run', token: hub, args: { update: 'upd_1', token: mine } })).toEqual({ started: true });
    // not twice at once
    await expect(send({ command: 'updater.run', token: hub, args: { update: 'upd_1', token: mine } })).rejects.toThrow('already running');
    expect(await send({ command: 'updater.status', token: hub })).toEqual({ running: true });
    for (let i = 0; i < 100 && control.running('upd_1'); i += 1) await new Promise((resolve) => setTimeout(resolve, 50));
    expect(control.running('upd_1')).toBe(false);
    expect(logs).toContain('launcher.updater.done');
    expect(await send({ command: 'updater.status', token: hub })).toEqual({ running: false });
  });

  it('answers an installer asking a hub with no control endpoint yet, instead of throwing in the launcher', async () => {
    // the pretend slot's hub has said no control address (''): the request is refused as unreachable, and the installer hears of it
    const slot = fakeSlot();
    const { data, send, control, token, records } = await launcher(slot);
    installer(data, 'upd_1', `
      process.on('message', (m) => {
        if (m.type === 'fnloom.updater.start') process.send({ type: 'fnloom.control', id: 'c1', command: 'update.status', args: {}, token: m.token });
        if (m.type === 'fnloom.control.result') { process.send({ type: 'fnloom.updater.done', state: m.ok ? 'done' : m.error.code }); setTimeout(() => process.exit(0), 20); }
      });
    `);
    expect(await send({ command: 'updater.run', token: token(['read', 'instances'], 'upd_1', true), args: { update: 'upd_1', token: token(['read', 'instances', 'progress'], 'upd_1') } })).toEqual({ started: true });
    for (let i = 0; i < 100 && control.running('upd_1'); i += 1) await new Promise((resolve) => setTimeout(resolve, 50));
    expect(records.find((record) => record.event === 'launcher.updater.done')?.fields).toMatchObject({ update: 'upd_1', state: 'UNREACHABLE' });
  });

  it('runs an installer that can write only its work folder, and never resumes one whose file changed', async () => {
    const slot = fakeSlot();
    const { data, send, logs, control, token } = await launcher(slot);
    // the installer tries to rewrite itself, then stops without finishing
    const { file } = installer(data, 'upd_1', `
      const { writeFileSync } = require('node:fs');
      process.on('message', (m) => {
        if (m.type !== 'fnloom.updater.start') return;
        let wrote = 'no';
        try { writeFileSync(${JSON.stringify(join(data, 'updates', 'upd_1', 'updater.mjs'))}, 'process.exit(9)'); wrote = 'yes'; } catch { wrote = 'refused'; }
        try { writeFileSync(require('node:path').join(m.dir, 'note.txt'), wrote); } catch {}
        setTimeout(() => process.exit(1), 20);
      });
    `, 'cjs');
    const told: string[] = [];
    const hubServer = await serveControl(process.platform === 'win32' ? `\\\\.\\pipe\\fnloom-lt-${String(Date.now())}` : join(data, 'run', 'h2.sock'), (request) => {
      told.push(`${request.command} ${JSON.stringify(request.args)}`);
      return Promise.resolve({ id: request.id, ok: true, result: null });
    });
    closers.push(() => hubServer.close());
    Object.defineProperty(slot, 'controlPath', { value: hubServer.address });
    const hub = token(['read', 'instances'], 'upd_1', true);
    expect(await send({ command: 'updater.run', token: hub, args: { update: 'upd_1', token: token(['read', 'instances', 'progress'], 'upd_1') } })).toEqual({ started: true });
    for (let i = 0; i < 200 && control.running('upd_1'); i += 1) await new Promise((resolve) => setTimeout(resolve, 50));
    expect(readFileSync(join(data, 'updates', 'upd_1', 'work', 'note.txt'), 'utf8')).toBe('refused');
    // its own file is untouched, so it was resumed once, then recorded as interrupted
    expect(logs.filter((l) => l === 'launcher.updater.stopped')).toHaveLength(2);
    // the launcher tells the hub after the installer stopped, without waiting for the answer
    await vi.waitFor(() => { expect(told.some((t) => t.includes('interrupted'))).toBe(true); });
    expect(readFileSync(file, 'utf8').startsWith('import')).toBe(true);
  });

  it('does not resume an installer whose file was changed after it stopped', async () => {
    const slot = fakeSlot();
    const { data, send, logs, control, token } = await launcher(slot);
    const { file } = installer(data, 'upd_1', `process.on('message', () => { setTimeout(() => process.exit(1), 500); });`);
    const told: string[] = [];
    const hubServer = await serveControl(process.platform === 'win32' ? `\\\\.\\pipe\\fnloom-lt3-${String(Date.now())}` : join(data, 'run', 'h3.sock'), (request) => {
      told.push(`${request.command} ${JSON.stringify(request.args)}`);
      return Promise.resolve({ id: request.id, ok: true, result: null });
    });
    closers.push(() => hubServer.close());
    Object.defineProperty(slot, 'controlPath', { value: hubServer.address });
    expect(await send({ command: 'updater.run', token: token(['read', 'instances'], 'upd_1', true), args: { update: 'upd_1', token: token(['read', 'instances', 'progress'], 'upd_1') } })).toEqual({ started: true });
    // changed by someone else while it ran
    writeFileSync(file, 'process.exit(0)');
    for (let i = 0; i < 200 && control.running('upd_1'); i += 1) await new Promise((resolve) => setTimeout(resolve, 50));
    expect(logs.filter((l) => l === 'launcher.updater.stopped')).toHaveLength(1);
    await vi.waitFor(() => { expect(told.some((t) => t.includes('its file had changed'))).toBe(true); });
  });
});
