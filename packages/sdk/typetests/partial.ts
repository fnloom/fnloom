// Compile-time proof for `partialOf`: every field of an object's fields made optional, keeping the ones already optional
// and their docs, so a change's args are written once with a create's. Nothing here runs: `npm run typecheck` fails if an
// expectation breaks.

import { expectType, g, partialOf, type Equal, type Infer } from '@fnloom/sdk';

// partialOf makes every field optional and keeps the ones already optional. An optional gin field's value is
// `T | undefined` (`g.optional`'s), so the key may also be written as `undefined`: TypeScript 7 tells that apart from
// `a?: T` under `exactOptionalPropertyTypes`, TypeScript 5.9's `Equal` does not.
const fields = partialOf({ a: g.text(), b: g.field(g.num(), { docs: 'b' }), c: g.optional(g.bool()) });
const partial = g.obj(fields);
expectType<Equal<Infer<typeof partial>, { a?: string | undefined; b?: number | undefined; c?: boolean | undefined }>>(true);
