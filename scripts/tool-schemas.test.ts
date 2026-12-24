/**
 * Every fn a model can call is sent as a strict tool whose parameters are the JSON schema the hub derives from the fn's
 * gin args (`StoreCatalog.signature`). A position in that schema with nothing in it (`{}`, or only a description)
 * tells the model nothing and lets the hub's own check accept anything: that is how `create_table` failed, when its
 * row type was a `z.custom` that became gin `any`. This test loads the hub's and every system's real manifest into
 * the catalog and fails on any such position, except the ones listed below, each with the reason it is any JSON.
 */
import { plainDeferred } from '@aeye/schema';
import { hub, manifestOf } from '@fnloom/sdk';
import { QualifiedName } from '@fnloom/core';
import { describe, expect, it } from 'vitest';
import { explicitNull, fnModeTool } from '../packages/hub/src/contextor/modes.ts';
import { CatalogFnViews } from '../packages/hub/src/contextor/views.ts';
import { agentTool, PendingCalls } from '../packages/hub/src/execution/tools.ts';
import { database } from '../systems/database/shared/index.ts';
import { catalogOfEverything as loadEverything, NOT_IN_THIS_TEST } from './everything.ts';


/**
 * Positions that are any JSON on purpose, as `fn` then the dotted path in its args. Each says why; a new entry needs a
 * reason as good, and a position that can be typed should be typed instead. Most are a value whose type another arg
 * names (a record of the type named, a system's config): the hub checks the value against that type when the fn runs.
 */
const ANY_JSON: Readonly<Record<string, string>> = {
  'hub/fns_save payload': "the payload of the kind named; that kind's system checks and describes it before it is saved",
  'hub/fns_save examples.[].args': "values of the saved fn's own args type, checked against it on save",
  'hub/fns_save examples.[].result': "values of the saved fn's own returns type, checked against it on save",
  'hub/llm_save examples.[].args': "values of the llm fn's own args type (its `args`), checked against it on save",
  'hub/llm_save examples.[].result': "values of the llm fn's own result type (its `returns`), checked against it on save",
  'hub/llm_try examples.[].args': "values of the llm fn's own args type, as for hub/llm_save",
  'hub/llm_try examples.[].result': "values of the llm fn's own result type, as for hub/llm_save",
  'hub/llm_try sample': "args of the llm fn being tried (its `args` type), rendered into its prompt",
  'hub/connection_update settings': "the connection's system's settings type, checked against it",
  'hub/record_save value': "a record of the type named, checked against that type",
  'hub/vault_declare value': "a plain (non-secret) entry's value, of the type it declares, checked against it",
  'hub/vault_set value': "a plain entry's value, of the entry's own type, checked against it (a secret's never comes this way)",
  'hub/record_update set.*': "fields of the type named (an object of them by name), checked against that type",
  'hub/set_actor_setting value': "the named setting's own type, checked against it",
  'hub/approve_pairing config': "the system's config type, checked against it",
  'hub/configure_system config': "the system's config type, checked against it",
  'hub/install_system config': "the system's config type, checked against it",
  'hub/install_package config': "the package's config type, checked against it",
  'hub/add_instance config': "the system's config type, checked against it",
  'api/test_request params.[].value': "a parameter value serialised by the operation's style: text, a number, a list or an object",
  'database/run_query args.*': "values of the saved query's own args (an object of them by name), checked against them",
  'hub/records_run_query args.*': "values of the saved query's own args (its params, sort and page, an object of them by name), different for every saved query; the hub checks them against that query's args type (argProblems) before it runs",
  'widgets/make_widget args.*': "values of the widget's own args (an object of them by name), checked against them",
  'artifacts/from_template values.*': "values of the template's own slots (an object of them by name), different for every template, checked against its slots' type",
  'artifacts/template_set template.slots': "a gin object type whose types may be of any system (artifacts/Money, hub/LongText), which a gin type arg would refuse; the fn checks it (slotsProblems)",
  'artifacts/template_set template.preview.*': "sample values of the template's own slots, as for artifacts/from_template",
  'schedule/add args': "fixed args of the fn it schedules (an object of them by name, which strict schemas send as key/value pairs), checked against that fn's args",
  'schedule/change args': "fixed args of the fn it schedules, as for schedule/add, checked against that fn's args",
  'hooks/save_hook definition': "a whole hook (its gin programs are JSON of gin's own grammar, which make_hook's agent writes), checked by the hook's zod shape and the kind's check",
  'hooks/test payload': "a payload of the hook's event type, checked against that type when the programs read it",
  'hooks/test definition': "a hook draft not saved yet, as for hooks/save_hook, checked by the hook payload parser before it is tried",
  'hub/event_emit_test payload': "a payload of the event type named, different for every type, checked against that type's own payload type at emit",
};

/**
 * Inside gin's TypeDef schema (an arg that holds a gin type), a literal's value, an enum's values and a class's options
 * in an inline extension are any JSON by gin's design: gin parses the definition, which checks them. So is a `new`
 * expression's value in gin's Expr grammar (a default's or a get's), checked against the type it names.
 */
const GIN_TYPEDEF_INSIDE = [/\.options\.(\*|value|values\.\*)$/, /^\$defs\.__schema\d+\|\d+\.value$/, /^\$defs\.Expr_new\.value$/];

/** A JSON schema node. */
type Node = Readonly<Record<string, unknown>>;

/** Keys that make a JSON schema say something about its value. */
const SAYS = ['type', 'anyOf', 'oneOf', 'allOf', '$ref', 'const', 'enum', 'not'];

function isNode(value: unknown): value is Node {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The dotted paths in a JSON schema whose schema says nothing. */
function emptyPositions(schema: Node, path: string, out: string[], seen: Set<Node>): string[] {
  if (seen.has(schema)) { return out; }
  seen.add(schema);
  if (!SAYS.some((key) => key in schema)) { out.push(path === '' ? '(args)' : path); return out; }
  const at = (part: string) => (path === '' ? part : `${path}.${part}`);
  const properties = schema['properties'];
  if (isNode(properties)) { for (const [key, child] of Object.entries(properties)) { if (isNode(child)) { emptyPositions(child, at(key), out, seen); } } }
  const extra = schema['additionalProperties'];
  if (isNode(extra)) { emptyPositions(extra, at('*'), out, seen); }
  const items = schema['items'];
  if (isNode(items)) { emptyPositions(items, at('[]'), out, seen); }
  for (const key of ['anyOf', 'oneOf', 'allOf']) {
    const members = schema[key];
    if (Array.isArray(members)) { members.forEach((member, i) => { if (isNode(member)) { emptyPositions(member, `${path}|${i}`, out, seen); } }); }
  }
  const defs = schema['$defs'];
  if (isNode(defs)) { for (const [key, child] of Object.entries(defs)) { if (isNode(child)) { emptyPositions(child, `$defs.${key}`, out, seen); } } }
  return out;
}

/** The hub's and every system's manifest, imported into a catalog. */
async function catalogOfEverything(): Promise<Omit<Awaited<ReturnType<typeof loadEverything>>, 'refused'>> {
  const { refused, ...everything } = await loadEverything();
  // fns of a kind (hub/chat) need their kind's system to describe them; they are checked where that runs
  expect(refused.filter((refusal) => !refusal.problems.includes(NOT_IN_THIS_TEST))).toEqual([]);
  return everything;
}

describe('tool schemas', () => {
  it('give every arg position of every fn a model can call a schema, but the listed any-JSON ones', async () => {
    const { catalog, manifests } = await catalogOfEverything();
    const found: string[] = [];
    let checked = 0;
    for (const manifest of manifests) {
      for (const fn of manifest.fns) {
        if (fn.visibility !== 'llm' && fn.visibility !== 'both') { continue; }
        const name = `${manifest.name}/${fn.name}`;
        if (await catalog.fn(QualifiedName.parse(name)) === undefined) { continue; } // a kind's fn this test can't describe
        const { argsJsonSchema } = await catalog.signature(QualifiedName.parse(name));
        checked += 1;
        for (const position of emptyPositions(argsJsonSchema, '', [], new Set())) {
          if (ANY_JSON[`${name} ${position}`] === undefined && !GIN_TYPEDEF_INSIDE.some((inside) => inside.test(position))) { found.push(`${name} ${position}`); }
        }
      }
    }
    expect(checked).toBeGreaterThan(50);
    expect(found).toEqual([]);
  });

  it('take a null at every arg whose docs give null a meaning, and tell it from the arg left out', async () => {
    const { catalog, manifests } = await catalogOfEverything();
    const promised: string[] = [];
    const broken: string[] = [];
    for (const manifest of manifests) {
      for (const fn of manifest.fns) {
        const name = `${manifest.name}/${fn.name}`;
        if (await catalog.fn(QualifiedName.parse(name)) === undefined) { continue; }
        const { argsJsonSchema } = await catalog.signature(QualifiedName.parse(name));
        const properties = isNode(argsJsonSchema['properties']) ? argsJsonSchema['properties'] : {};
        for (const [arg, node] of Object.entries(properties)) {
          if (!isNode(node) || typeof node['description'] !== 'string' || !/\bnull\b(?! clears)/.test(node['description'])) { continue; }
          promised.push(`${name} ${arg}`);
          const field = { properties: { [arg]: node }, required: [], $defs: argsJsonSchema['$defs'] };
          if (!explicitNull(field)) { broken.push(`${name} ${arg}: ${node['description']}`); }
        }
      }
    }
    expect(broken).toEqual([]);
    expect(promised).toEqual(expect.arrayContaining(['artifacts/sheet_annotate note', 'artifacts/deck_brand logo', 'artifacts/deck_replace_slide background']));
  });

  it('let the chat model create and edit saved queries only by describing them, never with query JSON', async () => {
    // the hub writes every query (hub/records_*): the chat model describes it in words
    const manifest = await manifestOf(hub, { version: '1.0.0', resources: false });
    const visible = new Set(manifest.fns.filter((fn) => fn.visibility === 'llm' || fn.visibility === 'both').map((fn) => fn.name));
    expect([...visible]).toEqual(expect.arrayContaining(['records_get_query', 'records_edit_query']));
    // query JSON is only ever the hub's authoring agent's: no fn takes a draft from outside it
    const names = manifest.fns.map((fn) => fn.name);
    for (const name of ['records_check_query', 'records_save_query', 'records_author_query']) { expect(names, name).not.toContain(name); }
    const queryFns = ['records_types', 'records_get_query', 'records_edit_query', 'records_run_query'];
    for (const fn of manifest.fns.filter((item) => queryFns.includes(item.name))) {
      expect(JSON.stringify(fn.args), fn.name).not.toContain('"draft"');
      expect(JSON.stringify(fn.args), fn.name).not.toContain('"query"');
    }
    // the database system no longer writes queries at all: it only runs and validates what the hub sends
    const db = await manifestOf(database, { version: '1.0.0', resources: false });
    const dbNames = db.fns.map((fn) => fn.name);
    for (const name of ['get_query', 'edit_query', 'check_query', 'save_query', 'author_query']) { expect(dbNames, name).not.toContain(name); }
    for (const fn of db.fns.filter((item) => item.visibility === 'llm' || item.visibility === 'both')) {
      expect(JSON.stringify(fn.args), fn.name).not.toContain('"draft"');
    }
  });

  it("sends create_table's row type as gin's obj TypeDef schema, and refuses the shapes a model guessed", async () => {
    const { catalog } = await catalogOfEverything();
    const signature = await catalog.signature(QualifiedName.parse('database/create_table'));
    const text = JSON.stringify(signature.argsJsonSchema);
    expect(text).toContain('"enum":["obj"]');
    const row = { name: 'obj', props: { id: { type: { name: 'num', options: { whole: true } } }, title: { type: { name: 'text' } } } };
    expect(signature.check({ table: 'Todo', type: row }).ok).toBe(true);
    for (const type of ['{"id":"string"}', [{ key: 'id', value: 'integer' }], null, { id: 'integer' }, { name: 'obj', props: { id: { type: { name: 'integer' } } } }]) {
      expect(signature.check({ table: 'Todo', type }).ok, JSON.stringify(type)).toBe(false);
    }
  });

  it("refuses, in the hub's own check of a chat call, query JSON sent to the query fns and wrong row types sent to alter_table", async () => {
    const { catalog } = await catalogOfEverything();
    const check = async (fn: string, args: unknown) => (await catalog.signature(QualifiedName.parse(fn))).check(args).ok;
    const query = { kind: 'select', fields: [{ expr: { kind: 'field-ref', source: 'orders', field: 'id' } }], from: { kind: 'type', type: 'orders' } };
    expect(await check('hub/records_get_query', { detailedDescription: 'paid orders' })).toBe(true);
    expect(await check('hub/records_get_query', { detailedDescription: 'paid orders', source: 'database/main' })).toBe(true);
    expect(await check('hub/records_get_query', { detailedDescription: 'paid orders', query })).toBe(false);
    expect(await check('hub/records_get_query', { query })).toBe(false);
    expect(await check('hub/records_edit_query', { name: 'hub/database_main.orders', instructions: 'Add the date.' })).toBe(true);
    expect(await check('hub/records_edit_query', { name: 'hub/database_main.orders', instructions: 'Add the date.', query })).toBe(false);
    const row = { name: 'obj', props: { id: { type: { name: 'num', options: { whole: true } } }, done: { type: { name: 'bool' } } } };
    expect(await check('database/alter_table', { table: 'Todo', type: row })).toBe(true);
    // a row type sent as a string holding its JSON is read as that JSON (the check repairs it, and the run records it)
    expect(await check('database/alter_table', { table: 'Todo', type: JSON.stringify(row) })).toBe(true);
    for (const type of [{ done: 'boolean' }, [{ name: 'done', type: 'bool' }], { name: 'obj', props: { done: { type: 'bool' } } }]) {
      expect(await check('database/alter_table', { table: 'Todo', type }), JSON.stringify(type)).toBe(false);
    }
  });
});

/**
 * Tool calls send a json schema and, if examples are available, at least
 * one. Every fn the chat model can see has an example (docs/harness.md "Kinds"), and its native tool in tools mode
 * ends its description with the first one, whether or not the turn chose any, and that description is what the model
 * gets (`agentTool`).
 */
describe('tool examples', () => {
  it('give every fn a model can see at least one example, and send the first with its native tool', async () => {
    const { catalog, manifests } = await catalogOfEverything();
    const views = new CatalogFnViews(catalog);
    const missing: string[] = [];
    const unsent: string[] = [];
    let checked = 0;
    for (const manifest of manifests) {
      for (const fn of manifest.fns) {
        if (fn.visibility !== 'llm' && fn.visibility !== 'both') { continue; }
        const name = `${manifest.name}/${fn.name}`;
        const [first] = fn.examples ?? [];
        if (first === undefined) { missing.push(name); continue; }
        const view = await views.view(QualifiedName.parse(name));
        if (view === undefined) { continue; } // a kind's fn this test can't describe
        for (const chosen of [undefined, []]) {
          const tool = fnModeTool(view, [], chosen);
          if (tool === undefined) { continue; }
          checked += 1;
          const sent = agentTool(tool, new PendingCalls()).input.description;
          // its examples are written through the request's plan when it is sent: in the code shape before
          if (!plainDeferred(sent).includes(`Example args: ${JSON.stringify(first.args)}`)) { unsent.push(name); }
        }
      }
    }
    expect(missing).toEqual([]);
    expect(checked).toBeGreaterThan(100);
    expect([...new Set(unsent)]).toEqual([]);
  });
});
