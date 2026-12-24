/** Test doubles of the access module's scopes. */
import type { AccessScope } from './index.ts';

/** The parts of a scope that say which resources are seen, all by one rule on the URI. */
export function seeing(sees: (uri: string) => boolean): Pick<AccessScope, 'seesUri' | 'seesUris' | 'seesRoot'> {
  return { seesUri: (uri) => Promise.resolve(sees(uri)), seesUris: (uris) => Promise.resolve(new Set(uris.filter(sees))), seesRoot: sees };
}
