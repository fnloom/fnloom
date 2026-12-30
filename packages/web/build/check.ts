/**
 * Check a built web app (`packages/web/dist`) against its size budget (`WEB_BUDGET` in `dist.ts`), printing each part's
 * size. Exits 1 when a part is over. Vite's build runs the same check itself; this is for a build already made.
 *
 * Run: npm run web:budget
 */
import { fileURLToPath } from 'node:url';
import { measureDist, overBudget } from './dist.ts';

const root = fileURLToPath(new URL('../dist', import.meta.url));
const lines = await measureDist(root);
for (const line of lines) {
  console.log(`${line.part}: ${String(line.bytes)} of ${String(line.budget)} bytes in ${String(line.files.length)} files`);
}
const over = overBudget(lines);
for (const problem of over) console.error(`web.budget.over: ${problem}`);
process.exit(over.length === 0 ? 0 : 1);
