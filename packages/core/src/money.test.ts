/**
 * Money is written one way everywhere (`formatCost`): this guard fails when product code writes dollars by hand with
 * `toFixed` (`$${cost.toFixed(2)}`), which shows "$0.00" for a small cost. Tests, test doubles and live-test logs are
 * left alone; CSV exports write raw numbers, never a "$" (the guard only looks for a "$" before the number).
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { formatCost } from './money.ts';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
/** Where product code lives. */
const PLACES = ['packages/core/src', 'packages/hub/src', 'packages/web/src', 'packages/sdk/src', 'packages/cli/src', 'packages/desktop/src', 'systems'];
/** Dollars written by hand: a "$" right before an interpolated `toFixed`. */
const HAND_MONEY = /\$\$\{[^}]*\.toFixed\(/;

function files(dir: string): string[] {
  let names: string[];
  try { names = readdirSync(dir); } catch { return []; }
  return names.flatMap((name) => {
    if (name === 'node_modules' || name === 'dist' || name.startsWith('.')) return [];
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return files(path);
    return /\.(ts|vue)$/.test(name) && !/\.test\.ts$|fakes\.ts$|testing\.ts$/.test(name) ? [path] : [];
  });
}

describe('money', () => {
  it('is written with formatCost everywhere, never by hand with toFixed', () => {
    const found = PLACES.flatMap((place) => files(join(ROOT, place))).flatMap((path) => readFileSync(path, 'utf8').split('\n').flatMap((line, index) => (HAND_MONEY.test(line) ? [`${relative(ROOT, path)}:${String(index + 1)}`] : [])));
    expect(found).toEqual([]);
  // it reads every product file, which on a fresh checkout (a cold disk cache, as in CI) can take longer than the default
  }, 120_000);

  it('formats the amounts the plan names', () => {
    expect([0, 0.00004, 0.0001, 0.00235, 0.7, 12.3456].map(formatCost)).toEqual(['$0', '<$0.0001', '$0.0001', '$0.0024', '$0.70', '$12.3456']);
  });
});
