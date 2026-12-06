/**
 * The npm package carries every file its code loads: each relative import (not `import type`, which is erased) of a
 * shipped source file resolves to another shipped file. A file left out of `SCRIPTS` (or a workspace's tracked files)
 * fails here instead of in `fnloom start` after a release (0.10.0: `scripts/stack.ts` imported
 * `scripts/launcher/front-door.ts`, which didn't ship, so the packed hub and the desktop app never started).
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, posix } from 'node:path';
import { describe, expect, it } from 'vitest';
import { REPO } from './config.ts';
import { sourceFiles } from './contents.ts';

/** Relative specifiers a file loads at run time: `import … from`, `export … from`, `import()`, `require()`. */
export function runtimeImports(text: string): string[] {
  const found: string[] = [];
  // static imports and re-exports, skipping `import type` / `export type` (erased when the code runs)
  for (const match of text.matchAll(/^\s*(import|export)\s+(type\s+)?(?:[^'";]*?\s+from\s+)?['"](\.{1,2}\/[^'"]+)['"]/gm)) {
    if (match[2] === undefined && match[3] !== undefined) { found.push(match[3]); }
  }
  for (const match of text.matchAll(/\b(?:import|require)\(\s*['"](\.{1,2}\/[^'"]+)['"]\s*\)/g)) {
    if (match[1] !== undefined) { found.push(match[1]); }
  }
  return found;
}

/** Built output the package gets beside its source (`pack.ts` adds the web build and the premade zips). */
const BUILT = [/^packages\/web\/dist\//, /^premade\//];
/** Shipped files only a developer runs from a checkout (a system's preview pages and their screenshots). */
const DEV_ONLY = [/^systems\/[^/]+\/client\/preview\//];

describe('the npm package contents', () => {
  it('finds runtime imports and skips type-only ones', () => {
    expect(runtimeImports([
      "import { a } from './a.ts';",
      "import type { B } from './b.ts';",
      "export { c } from '../c.ts';",
      "export type { D } from './d.ts';",
      "const e = await import('./e.ts');",
      "import './f.ts';",
      "import { g } from 'node:fs';",
    ].join('\n'))).toEqual(['./a.ts', '../c.ts', './f.ts', './e.ts']);
  });

  it('ships every file a shipped file imports', () => {
    const shipped = new Set(sourceFiles());
    const missing: string[] = [];
    for (const file of shipped) {
      if (!/\.(ts|mts|js|mjs|cjs)$/.test(file) || DEV_ONLY.some((pattern) => pattern.test(file)) || !existsSync(join(REPO, file))) { continue; }
      for (const specifier of runtimeImports(readFileSync(join(REPO, file), 'utf8'))) {
        const target = posix.normalize(posix.join(dirname(file).replace(/\\/g, '/'), specifier.split('?')[0] ?? specifier));
        if (BUILT.some((pattern) => pattern.test(target))) { continue; }
        // a folder or an extensionless specifier: whatever Node.js or tsx would load
        const candidates = [target, `${target}.ts`, `${target}.js`, `${target}/index.ts`, `${target}/index.js`];
        if (!candidates.some((candidate) => shipped.has(candidate))) { missing.push(`${file} imports ${specifier}`); }
      }
    }
    expect(missing).toEqual([]);
  });
});
