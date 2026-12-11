/**
 * fs's config page: the problems people must fix (no folder, a relative path, a missing or repeated name, a default
 * command time past the longest), a root's name following its folder, and the page itself: a first run says where to
 * start, a folder added and picked hands the draft back, and the folder picker asks fs through its config actions.
 */
import type { Delivery } from '@fnloom/sdk';
import { fakeHost, fakeHub } from '@fnloom/sdk/client-ui/testing';
import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fs } from '../shared/index.ts';
import { fsProblems, newRoot, rootNameOf, withPath, type FsConfig } from './config.ts';
import { fakeFsSystem } from './fakes.ts';
import FsConfigPage from './FsConfig.vue';

afterEach(() => { document.body.innerHTML = ''; });

describe('fs’s config problems', () => {
  it('asks for a folder, a full path and a name, each once', () => {
    expect(fsProblems({ roots: [] })).toEqual({ roots: ['Add at least one folder for fs to work in.'] });
    const problems = fsProblems({ roots: [{ path: 'test', name: '', writable: true, index: 'all' }, { path: '/a', name: 'a/b', writable: true, index: 'all' }] });
    expect(problems['roots.0.path']?.[0]).toContain('relative path');
    expect(problems['roots.0.name']).toEqual(['Give it a short name.']);
    expect(problems['roots.1.name']?.[0]).toContain('can’t have /');
  });

  it('refuses a folder or a name twice, and a default command time past the longest', () => {
    const twice = fsProblems({ roots: [{ path: '/a/', name: 'a', writable: true, index: 'all' }, { path: '/A', name: 'A', writable: false, index: 'none' }], commands: { timeout: 60_000, maxTimeout: 30_000 } });
    expect(twice['roots.1.path']).toEqual(['This folder is already in the list.']);
    expect(twice['roots.1.name']).toEqual(['Another folder is already called “A”.']);
    expect(twice['commands.timeout']).toEqual(['This can’t be longer than the longest a command may run.']);
    expect(fsProblems({ roots: [{ path: 'C:\\work', name: 'work', writable: true, index: 'on-read' }] })).toEqual({});
  });

  it('names a root after its folder until the name is changed', () => {
    expect(rootNameOf('/home/ada/My Notes')).toBe('my-notes');
    const picked = withPath(newRoot(), '/home/ada/projects');
    expect(picked.name).toBe('projects');
    expect(withPath(picked, '/home/ada/notes').name).toBe('notes');
    expect(withPath({ ...picked, name: 'work' }, '/home/ada/notes').name).toBe('work');
  });
});

/** A delivery already answered with `value`. */
function answered<R>(value: R): Delivery<R> {
  return { id: undefined, status: 'done', result: Promise.resolve(value) };
}

/** fs's config page with a fake system whose folder picker answers from `folders`, recording each `change`. */
function page(config: FsConfig | undefined) {
  const changes: FsConfig[] = [];
  const folders = vi.fn((input: { path: string | null }) => answered({ path: input.path, parent: null, folders: [{ name: 'notes', path: '/home/ada/notes' }] }));
  const checkFolder = vi.fn((_input: { path: string }) => answered({ exists: true, folder: true, writable: true }));
  const { provide } = fakeHost({ hub: fakeHub({}).hub, system: 'fs', page: 'config' });
  const system = { ...fakeFsSystem().system, send: { folders, check_folder: checkFolder } };
  const wrapper = mount(FsConfigPage, {
    props: {
      config, type: fs.defs.config, validate: () => Promise.resolve([]), system,
      change: (value: FsConfig) => { changes.push(value); void wrapper.setProps({ config: value }); },
    },
    global: { provide },
  });
  return { wrapper, changes, folders, checkFolder };
}

describe('fs’s config page', () => {
  it('starts a first run with where to begin, and adds the first folder', async () => {
    const { wrapper, changes } = page(undefined);
    await flushPromises();
    expect(wrapper.find('[data-testid="config-start"]').text()).toContain('Start here: pick a folder fnloom can work in');
    await wrapper.find('[data-testid="fs-add-first"]').trigger('click');
    expect(changes.at(-1)).toEqual({ roots: [newRoot()] });
    expect(wrapper.find('[data-testid="config-start"]').exists()).toBe(false);
  });

  it('shows a saved relative root as a problem, and names a folder typed in full after it', async () => {
    const { wrapper, changes, checkFolder } = page({ roots: [{ path: 'test', name: 'test', writable: true, index: 'all' }] });
    await flushPromises();
    expect(wrapper.find('[data-testid="fs-root-path-0"] [data-testid="config-problem"]').text()).toContain('“test” is a relative path');
    await wrapper.find('[data-testid="fs-root-path-0"] [data-testid="path-input"] input').setValue('/home/ada/notes');
    expect(changes.at(-1)?.roots[0]).toEqual({ path: '/home/ada/notes', name: 'notes', writable: true, index: 'all' });
    await new Promise((resolve) => { setTimeout(resolve, 450); });
    await flushPromises();
    expect(checkFolder).toHaveBeenCalledWith({ path: '/home/ada/notes' });
  });

  it('browses folders through fs’s config action', async () => {
    const { wrapper, folders } = page({ roots: [{ path: '', name: '', writable: false, index: 'none' }] });
    await wrapper.find('[data-testid="fs-root-path-0"] [data-testid="path-browse"]').trigger('click');
    await flushPromises();
    expect(folders).toHaveBeenCalledWith({ path: null });
    expect(wrapper.find('[data-path="/home/ada/notes"]').exists()).toBe(true);
  });

  it('keeps the parts it doesn’t draw as they are', async () => {
    const root: FsConfig['roots'][number] = { path: '/srv', name: 'srv', writable: true, index: 'all' };
    const saved: FsConfig = { roots: [root], secrets: ['*.pem'], sensitive: [], self: '/opt/fs' };
    const { wrapper, changes } = page(saved);
    await wrapper.find('[data-testid="fs-root-writable-0"] input[type="checkbox"]').setValue(false);
    expect(changes.at(-1)).toEqual({ ...saved, roots: [{ ...root, writable: false }] });
  });
});
