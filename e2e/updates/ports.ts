/**
 * The ports the update tests use: each its fixed default, or, when `FNLOOM_TEST_PORT_BASE` is set, that base plus the
 * test's small offset (0–19), so two checkouts can run `npm run test:updates` at once (say one on the defaults and one
 * with `FNLOOM_TEST_PORT_BASE=4920`).
 */
export function testPort(fallback: number, offset: number): number {
  const set = process.env['FNLOOM_TEST_PORT_BASE'];
  if (set === undefined || set === '') return fallback;
  const base = Number(set);
  if (!Number.isInteger(base) || base < 1024 || base > 65_000) throw new Error(`FNLOOM_TEST_PORT_BASE (${set}) isn't a port between 1024 and 65000`);
  return base + offset;
}
