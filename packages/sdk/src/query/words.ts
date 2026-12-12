/**
 * What the query fns of every source say (Phil's follow-up, 2026-12-12): the `types` fn comes first, every request is
 * written in exact type and field names, an ambiguous field is asked about, never guessed, and an unwatched run picks
 * the most likely field and says which it used. The hub's data query (`hub/records_*`), which writes every query over
 * every source, uses these words.
 */

/** `get_query`'s description, as the plan proposed it (the chat model and the authoring agent both read it). */
export const GET_QUERY_DESCRIPTION = [
  'Before calling this, call `types` (no args first, then drill into the types you need) and work out which types and',
  'fields the request is about and where they live: hub data or which database. Write `detailedDescription` in terms',
  'of those exact types and fields (`tasks/Task.due`, not "the date"). If the request could mean more than one type',
  'or field against what `types` shows (a type with several dates: due, scheduled, created, updated; several people',
  'fields; an amount with and without tax; "open" as a state or a filter), ask the person which one they mean before',
  'calling. Never guess a field; never call without having seen the types it uses.',
].join(' ');

/** What a run with nobody to ask does with an ambiguous field (decided: the most likely, and say which). */
export const UNWATCHED_FIELDS = 'When nobody is watching (an unwatched run, with nobody to ask), pick the field the request most likely means and say in your answer which field you used.';

/** `types`'s instructions, the first words. */
export const TYPES_FIRST = 'Call this before any query, and before telling the person what data exists.';

/** How to read and narrow a `types` answer. */
export const TYPES_GUIDE = [
  'With no args it maps where data lives: the hub\'s data (records of the stored types systems keep, grouped by system) and every database you may use, each with its types.',
  'It shows as much as fits its character budget: `level` 1 is every field with every detail; 2 fields with their kinds; 3 field names; 4 the types only.',
  'When something was left out, `omitted` says how much and `more` lists the calls that show it: call them (or name `types` and `fields` yourself) to see the fields a request needs, with their details, before you write a query.',
  '`source` keeps to one place (`hub`, or a source system such as `database/main`); `types` names types as the answer listed them; `fields` names fields as `<type>.<field>`.',
].join(' ');

/** The rule on ambiguous fields, for instructions and context items. */
export const ASK_WHEN_AMBIGUOUS = [
  'Write every request in the exact type and field names `types` showed.',
  'When a request could mean more than one field (which date: due, scheduled, created or updated?), ask the person which one before querying; never guess a field.',
  UNWATCHED_FIELDS,
].join(' ');

/** The order of work for any data question, for the context items of both sources. */
export const QUERY_STEPS = [
  '1. Call hub/records_types with no args to see where the data lives (the hub\'s data, or which database) and what types there are; then call it again for the types you need, to see their fields and details.',
  '2. Work out the exact types and fields the request is about. If a field is ambiguous, ask the person which one they mean; never guess a field. With nobody to ask, use the most likely and say which you used.',
  '3. Search for a saved query that does it; else call hub/records_get_query with a detailed description in those exact names (and `source`: `hub`, or the source such as `database/main`).',
  '4. Next time, call the saved query fn it gave (or hub/records_run_query with it).',
].join('\n');
