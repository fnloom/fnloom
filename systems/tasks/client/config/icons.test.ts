/** The tasks config's icons are all in the app's icon set, and so are the built-in looks' icons. */
import { describe, expect, it } from 'vitest';
import { ICONS } from '../../../../packages/web/src/ui/icons.ts';
import { MARKER_STYLE_DEFAULTS, PRIORITY_STYLE_DEFAULTS, RELATION_STYLE_DEFAULTS, STATE_STYLE_DEFAULTS } from '../../shared/index.ts';
import { TASK_ICONS } from './icons.ts';

describe('the tasks config’s icons', () => {
  it('are every one in the app’s icon set, the defaults too', () => {
    const known = new Set(Object.keys(ICONS));
    const defaults = [STATE_STYLE_DEFAULTS, PRIORITY_STYLE_DEFAULTS, MARKER_STYLE_DEFAULTS, RELATION_STYLE_DEFAULTS].flatMap((d) => Object.values(d).map((one) => one.icon));
    expect([...TASK_ICONS, ...defaults].filter((name) => !known.has(name))).toEqual([]);
    const offered = new Set<string>(TASK_ICONS);
    expect(defaults.filter((name) => !offered.has(name))).toEqual([]);
  });
});
