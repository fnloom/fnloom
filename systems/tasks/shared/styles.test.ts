/**
 * The style resolver (the admin's look over the built-in one, for states, priorities, markers, relation kinds, types,
 * categories and sub-statuses) and the sub-status helpers: matching by text, defaults, the reset on a state change,
 * grouping by text across states, and the config's problems.
 */
import { parseValue } from '@fnloom/sdk';
import { describe, expect, it } from 'vitest';
import {
  defaultSubStatus, isListedSubStatus, matchSubStatus, NO_SUB_STATUS, STATE_STYLE_DEFAULTS, styleOf, styleProblems, subStatusAfterMove, subStatusGroupOf, subStatusGroups,
  subStatusKey, subStatusProblem, subStatusesOf, type TaskStyles,
} from './styles.ts';
import { TasksConfig } from './index.ts';

const STYLES: TaskStyles = {
  states: [
    { state: 'open', subStatuses: [{ text: 'Triage' }, { text: 'Waiting on vendor', color: '#aa0000' }, { text: 'triage ' }], defaultSubStatus: 'triage' },
    { state: 'active', color: '#123456', icon: 'zap', label: 'Doing', subStatuses: [{ text: 'waiting  on VENDOR' }, { text: 'Coding' }], defaultSubStatus: 'Nope' },
  ],
  priorities: [{ priority: 'urgent', color: '#ff0000' }],
  markers: { overdue: '#000000' },
  relations: [{ kind: 'blocks', color: '#00ff00' }],
};

describe('styleOf', () => {
  it('gives the built-in look, light or dark, where the admin set nothing', () => {
    expect(styleOf(undefined, 'state', 'done')).toEqual({ color: STATE_STYLE_DEFAULTS.done.color[0], icon: 'success', label: 'Done', custom: false });
    expect(styleOf({}, 'state', 'done', { dark: true }).color).toBe(STATE_STYLE_DEFAULTS.done.color[1]);
    expect(styleOf({}, 'priority', 'high')).toMatchObject({ icon: 'arrow-up', label: 'High', custom: false });
    expect(styleOf({}, 'marker', 'blocked').label).toBe('Blocked');
    expect(styleOf({}, 'relation', 'parent').label).toBe('Parent of');
  });

  it('uses the admin\'s colour, icon and label', () => {
    const source = { styles: STYLES };
    expect(styleOf(source, 'state', 'active', { dark: true })).toEqual({ color: '#123456', icon: 'zap', label: 'Doing', custom: true });
    expect(styleOf(source, 'priority', 'urgent')).toMatchObject({ color: '#ff0000', icon: 'warning', custom: true });
    expect(styleOf(source, 'marker', 'overdue').color).toBe('#000000');
    expect(styleOf(source, 'relation', 'blocks').color).toBe('#00ff00');
    expect(styleOf(source, 'relation', 'related').custom).toBe(false);
  });

  it('reads types and categories from their records, neutral when unknown', () => {
    const source = { types: [{ key: 'bug', label: 'Bug', color: '#ee0000', icon: 'warning' }], categories: [{ key: 'ops', label: 'Ops' }] };
    expect(styleOf(source, 'type', 'bug')).toEqual({ color: '#ee0000', icon: 'warning', label: 'Bug', custom: true });
    expect(styleOf(source, 'category', 'ops')).toMatchObject({ icon: 'hash', label: 'Ops', custom: false });
    expect(styleOf(source, 'type', 'gone')).toMatchObject({ icon: 'layers', label: 'gone', custom: false });
    expect(styleOf(source, 'state', 'nonsense')).toMatchObject({ label: 'nonsense', custom: false });
  });

  it('finds a sub-status by text across states, its own colour first, else its state\'s', () => {
    const source = { styles: STYLES };
    expect(styleOf(source, 'subStatus', ' waiting on vendor ')).toEqual({ color: '#aa0000', icon: undefined, label: 'Waiting on vendor', custom: true });
    // under active it is active's entry: no colour of its own, so active's colour
    expect(styleOf(source, 'subStatus', 'Waiting on vendor', { state: 'active' })).toMatchObject({ color: '#123456', label: 'waiting  on VENDOR', custom: false });
    expect(styleOf(source, 'subStatus', 'Unknown thing')).toMatchObject({ label: 'Unknown thing', custom: false });
  });
});

describe('sub-statuses', () => {
  it('match by text with spaces trimmed and case ignored, kept as configured, each text once', () => {
    expect(subStatusKey('  Waiting   on Vendor ')).toBe('waiting on vendor');
    expect(subStatusKey(undefined)).toBe('');
    expect(subStatusesOf(STYLES, 'open').map((d) => d.text)).toEqual(['Triage', 'Waiting on vendor']);
    expect(matchSubStatus(STYLES, 'open', ' TRIAGE')).toBe('Triage');
    expect(matchSubStatus(STYLES, 'open', 'Coding')).toBeUndefined();
    expect(matchSubStatus(STYLES, 'done', 'Triage')).toBeUndefined();
  });

  it('has a default only when it is one of the state\'s texts', () => {
    expect(defaultSubStatus(STYLES, 'open')).toBe('Triage');
    expect(defaultSubStatus(STYLES, 'active')).toBeUndefined();
    expect(defaultSubStatus(STYLES, 'done')).toBeUndefined();
    expect(defaultSubStatus(undefined, 'open')).toBeUndefined();
  });

  it('says why one doesn\'t fit, with the state\'s list', () => {
    expect(subStatusProblem(STYLES, 'open', 'triage')).toBeUndefined();
    expect(subStatusProblem(STYLES, 'open', 'Coding')).toBe('"Coding" is not a sub-status of open (Open); it is one of "Triage", "Waiting on vendor".');
    expect(subStatusProblem(STYLES, 'done', 'x')).toContain('has no sub-statuses');
    expect(isListedSubStatus(STYLES, 'open', 'Coding')).toBe(false);
    expect(isListedSubStatus(STYLES, 'open', undefined)).toBe(true);
  });

  it('resets to the new state\'s default on a state change, unless the change sets one the new state lists', () => {
    // a move carrying the old sub-status: the default (or none)
    expect(subStatusAfterMove(STYLES, { state: 'active', subStatus: 'Coding' }, { state: 'open', subStatus: 'Coding' })).toBe('Triage');
    expect(subStatusAfterMove(STYLES, { state: 'open', subStatus: 'Triage' }, { state: 'active', subStatus: 'Triage' })).toBeUndefined();
    // the same text carried across: still the default (it wasn't chosen with the move)
    expect(subStatusAfterMove(STYLES, { state: 'open', subStatus: 'Waiting on vendor' }, { state: 'active', subStatus: 'Waiting on vendor' })).toBeUndefined();
    // chosen with the move, and listed: kept in its configured spelling
    expect(subStatusAfterMove(STYLES, { state: 'open', subStatus: 'Triage' }, { state: 'active', subStatus: 'coding' })).toBe('Coding');
    // no state change: left alone, an unlisted one too
    expect(subStatusAfterMove(STYLES, { state: 'open', subStatus: 'Gone' }, { state: 'open', subStatus: 'Gone' })).toBe('Gone');
    // a new task: its own when listed, else the default
    expect(subStatusAfterMove(STYLES, undefined, { state: 'open' })).toBe('Triage');
    expect(subStatusAfterMove(STYLES, undefined, { state: 'open', subStatus: 'waiting on vendor' })).toBe('Waiting on vendor');
  });

  it('groups by text across states, first spelling and colour, then unlisted texts, then none', () => {
    const groups = subStatusGroups(STYLES, ['Triage', 'Old thing', undefined, 'WAITING ON VENDOR']);
    expect(groups.map((g) => [g.key, g.label, g.states, g.listed])).toEqual([
      ['triage', 'Triage', ['open'], true],
      ['waiting on vendor', 'Waiting on vendor', ['open', 'active'], true],
      ['coding', 'Coding', ['active'], true],
      ['old thing', 'Old thing', [], false],
      ['', NO_SUB_STATUS, [], true],
    ]);
    expect(groups[1]?.color).toBe('#aa0000');
    expect(subStatusGroups(undefined, [], { withNone: true }).map((g) => g.key)).toEqual(['']);
    expect(subStatusGroupOf(STYLES, { state: 'active', subStatus: 'waiting on vendor' })).toEqual({ key: 'waiting on vendor', label: 'waiting  on VENDOR', listed: true });
    expect(subStatusGroupOf(STYLES, { state: 'done', subStatus: 'Triage' })).toEqual({ key: 'triage', label: 'Triage', listed: false });
    expect(subStatusGroupOf(STYLES, { state: 'open' })).toEqual({ key: '', label: NO_SUB_STATUS, listed: true });
  });

  it('finds the config\'s problems: twice-written entries and a default not in its list', () => {
    expect(styleProblems(STYLES)).toEqual([
      { path: 'states.0.subStatuses.2', message: 'The sub-status "triage" is written twice; the first one is used' },
      { path: 'states.1.defaultSubStatus', message: '"Nope" is not one of active\'s sub-statuses' },
    ]);
    expect(styleProblems(undefined)).toEqual([]);
  });

  it('is part of the system config, every field optional, colours as hex', () => {
    expect(parseValue(TasksConfig, {})).toEqual({});
    expect(parseValue(TasksConfig, { lease: 60_000, ...STYLES }).states?.[1]?.label).toBe('Doing');
    expect(() => parseValue(TasksConfig, { markers: { overdue: 'red' } })).toThrow();
    expect(() => parseValue(TasksConfig, { states: [{ state: 'open', subStatuses: [{ text: '' }] }] })).toThrow();
  });
});
