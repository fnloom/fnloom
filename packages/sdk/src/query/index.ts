/**
 * `@fnloom/sdk/query`: the query pipeline every query source shares (the database system, the hub's data query): one
 * query shape (`get_query`, `run_query`, `edit_query`, `drill_down`), one `types` fn shape, and one pipeline over
 * Phil's `@aeye/query`: compile and check a saved query, plan its SQL for a call, read rows into a `ResultTable`, drill
 * into a group, render types under a budget, and the authoring agent that writes saved queries. Each source supplies
 * only its `@aeye/query` engine and how it reads and saves.
 */
export * from './compile.ts';
export * from './results.ts';
export * from './shapes.ts';
export * from './types-fn.ts';
export * from './authoring.ts';
export * from './words.ts';
