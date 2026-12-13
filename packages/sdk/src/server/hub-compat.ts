/**
 * What a system sends a hub, as a hub of its welcome's features (`Welcome.features`) takes it. A contract field newer
 * than the hub is left out instead of sent: an older hub would drop it anyway, or refuse it.
 *
 * - **`events`** (`EVENTS_FEATURE`): a hub without it gets no `emits`, no `listens` and no `events` grant (an older
 *   hub's grants schema refuses that capability).
 * - **`refs`** (`REFS_FEATURE`): a hub without it gets its stored types without their declared refs and indexes
 *   (`records.refs`, `records.indexes`) and its types without `query`.
 * - **An install card's contract** (`PreviewAnswer.contract`): the hub hashes it to check it is the one the card binds
 *   (`contractHash`), and a hub that drops a field hashes what is left, so the hashes differ and the card is refused.
 *   A contract that declares anything the hub doesn't know isn't sent: the card goes without the hub's "what it
 *   changes" summary, as a host from before contracts went with cards. The hashes the card and the pairing bind are the
 *   system's own (`contractHash` on its full contract) and stay as they are.
 */
import { EVENTS_FEATURE, REFS_FEATURE, type Manifest, type ManifestPatch, type PreviewAnswer, type TypeDecl } from '@fnloom/core';

/** Whether the hub's welcome names a feature (no welcome yet, or an older hub: none). */
const has = (features: readonly string[] | undefined, feature: string): boolean => features?.includes(feature) === true;

/** A type as a hub without `refs` takes it: no declared refs or indexes on its records, and no `query`. */
function typeWithoutRefs(type: TypeDecl): TypeDecl {
  const { query: _query, ...rest } = type;
  if (rest.records === undefined) return rest;
  const { refs: _refs, indexes: _indexes, ...records } = rest.records;
  return { ...rest, records };
}

/** Whether a type declares anything a hub without `refs` doesn't know. */
const typeUsesRefs = (type: TypeDecl): boolean => type.query !== undefined || type.records?.refs !== undefined || type.records?.indexes !== undefined;

/** The manifest as a hub of these features takes it (see the file's notes). */
export function manifestForHub(manifest: Manifest, features: readonly string[] | undefined): Manifest {
  let out = manifest;
  if (!has(features, EVENTS_FEATURE)) {
    const { emits: _emits, listens: _listens, ...rest } = out;
    const hub = rest.grants?.hub;
    out = hub === undefined || !hub.includes('events') ? rest : { ...rest, grants: { ...rest.grants, hub: hub.filter((capability) => capability !== 'events') } };
  }
  if (!has(features, REFS_FEATURE) && out.types.some(typeUsesRefs)) out = { ...out, types: out.types.map(typeWithoutRefs) };
  return out;
}

/** A manifest patch as a hub of these features takes it: its upserted types without refs, indexes and `query` on one without `refs`. */
export function patchForHub(patch: ManifestPatch, features: readonly string[] | undefined): ManifestPatch {
  const types = patch.upsert.types;
  if (has(features, REFS_FEATURE) || types === undefined || !types.some(typeUsesRefs)) return patch;
  return { ...patch, upsert: { ...patch.upsert, types: types.map(typeWithoutRefs) } };
}

/** Whether a contract declares anything a hub of these features doesn't know (it would hash it differently). */
export function contractNewerThanHub(contract: Manifest, features: readonly string[] | undefined): boolean {
  const events = contract.emits !== undefined || contract.listens !== undefined || contract.grants?.hub.includes('events') === true;
  return (events && !has(features, EVENTS_FEATURE)) || (!has(features, REFS_FEATURE) && contract.types.some(typeUsesRefs));
}

/** A preview answer as a hub of these features takes it: an install card's contract left out when the hub would hash it differently. */
export function previewForHub(answer: PreviewAnswer, features: readonly string[] | undefined): PreviewAnswer {
  if (!('preview' in answer) || answer.contract === undefined || !contractNewerThanHub(answer.contract, features)) return answer;
  const { contract: _contract, ...rest } = answer;
  return rest;
}
