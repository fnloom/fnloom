import { describe, expect, it } from 'vitest';
import { InstanceName, SystemName } from '../primitives.ts';
import { chatInstancesOn, instanceDescription, patchInstances, rootLine } from './chat-instances.ts';

const FS = SystemName.parse('fs');
const WEB = SystemName.parse('web');
const MAIN = InstanceName.parse('main');
const SANDBOX = InstanceName.parse('sandbox');

describe('a chat\'s instances', () => {
  it('describes an instance by its admin\'s words, else its machine and roots', () => {
    const roots = [{ name: 'harness', path: '/home/me/harness', writable: true }, { name: 'docs', path: '/srv/docs', writable: false }];
    expect(instanceDescription({ description: '  The sandbox.  ', machine: 'desk-pc', roots })).toBe('The sandbox.');
    expect(instanceDescription({ description: '', machine: 'desk-pc', roots })).toBe('On desk-pc, roots: "harness" /home/me/harness (writable), "docs" /srv/docs (read-only).');
    expect(instanceDescription({ machine: 'desk-pc' })).toBe('On desk-pc.');
    expect(instanceDescription({})).toBe('On an unnamed machine.');
    expect(rootLine({ name: 'x', path: 'file:///x' })).toBe('"x" file:///x');
  });

  it('keeps every instance on without a choice, and only the chosen ones with one', () => {
    expect(chatInstancesOn(undefined, FS, [MAIN, SANDBOX])).toEqual([MAIN, SANDBOX]);
    expect(chatInstancesOn({ [FS]: [SANDBOX] }, FS, [MAIN, SANDBOX])).toEqual([SANDBOX]);
    expect(chatInstancesOn({ [FS]: [SANDBOX] }, WEB, [MAIN])).toEqual([MAIN]);
  });

  it('patches a choice per system: set, cleared with null, others kept; none left is no choice', () => {
    const one = patchInstances(undefined, { [FS]: [SANDBOX, SANDBOX] });
    expect(one).toEqual({ fs: ['sandbox'] });
    expect(patchInstances(one, { [WEB]: [MAIN] })).toEqual({ fs: ['sandbox'], web: ['main'] });
    expect(patchInstances(one, { [FS]: null })).toBeUndefined();
  });
});
