import { describe, expect, it } from 'vitest';
import { roleView, roleViews } from '../test/build2.ts';
import { roleUnset, rolesShown, unsetSummary, unsetText } from './roles.ts';

describe('roles with no model', () => {
  it('counts a role with no model of its own, no hub default and nothing borrowed', () => {
    expect(roleUnset(roleView('speak'))).toBe(true);
    expect(roleUnset(roleView('chat'))).toBe(false);
    // it borrows the Chat model, so it works
    expect(roleUnset(roleView('chat_suggest'))).toBe(false);
    // dictation without a model is the browser's
    expect(roleUnset(roleView('dictate', { from: 'none', choice: undefined, resolved: undefined }))).toBe(false);
  });

  it('says what won’t work, and how many', () => {
    expect(unsetText('speak')).toMatch(/^No model: Speech won’t work\. /);
    expect(unsetSummary(0)).toBe('');
    expect(unsetSummary(1)).toBe('1 role has no model');
    expect(unsetSummary(3)).toBe('3 roles have no model');
  });

  it('lists the unset roles first, or only them', () => {
    const rows = roleViews();
    const all = rolesShown(rows, 'all');
    const unset = rows.filter(roleUnset);
    expect(all).toHaveLength(rows.length);
    expect(all.slice(0, unset.length)).toEqual(unset);
    expect(rolesShown(rows, 'unset')).toEqual(unset);
  });
});
