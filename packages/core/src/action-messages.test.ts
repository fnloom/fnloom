import { describe, expect, it } from 'vitest';
import {
  actionStatus, checkActionTemplates, isSecretName, liveLine, redactArgs, REDACTED, schemaFields, schemaHasPath, shortenJson, shortenResult, tailOf, templateProblem,
  type ActionShape,
} from './action-messages.ts';
import { DEFAULT_STATUS, resolveStatus } from './status.ts';
import { QualifiedName } from './primitives.ts';

const shape: ActionShape = {
  input: {
    type: 'object',
    properties: {
      title: { type: 'string' },
      labels: { type: 'array', items: { type: 'string' } },
      owner: { $ref: '#/$defs/Person' },
      when: { anyOf: [{ type: 'string' }, { type: 'object', properties: { start: { type: 'string' } } }] },
    },
    required: ['title'],
    $defs: { Person: { type: 'object', properties: { name: { type: 'string' } } } },
  },
  output: { type: 'object', properties: { id: { type: 'string' }, url: { type: 'string' } } },
};

describe('schema paths', () => {
  it('follows properties, refs, list items and union branches', () => {
    expect(schemaHasPath(shape.input, ['title'])).toBe(true);
    expect(schemaHasPath(shape.input, ['owner', 'name'])).toBe(true);
    expect(schemaHasPath(shape.input, ['labels', '0'])).toBe(true);
    expect(schemaHasPath(shape.input, ['when', 'start'])).toBe(true);
    expect(schemaHasPath(shape.input, ['nope'])).toBe(false);
    expect(schemaHasPath(shape.input, ['owner', 'email'])).toBe(false);
  });

  it('lists the fields a template may name', () => {
    expect(schemaFields(shape.input)).toEqual(expect.arrayContaining(['title', 'labels', 'owner', 'owner.name', 'when', 'when.start']));
  });
});

describe('templateProblem', () => {
  it('takes templates that name real fields', () => {
    expect(templateProblem('Creating {args.title}…', 'active', 'one', shape)).toBeUndefined();
    expect(templateProblem('Assigning {args.owner.name|someone}…', 'active', 'one', shape)).toBeUndefined();
    expect(templateProblem('Created {output.url}', 'done', 'one', shape)).toBeUndefined();
    expect(templateProblem('Creating {n} items with {fn}…', 'active', 'many', shape)).toBeUndefined();
  });

  it('drops a template naming a missing field, and says which', () => {
    expect(templateProblem('Creating {args.name}…', 'active', 'one', shape)).toContain('no input field name');
    expect(templateProblem('Created {output.missing}', 'done', 'one', shape)).toContain('no field missing');
  });

  it('drops a template that does not compile', () => {
    expect(templateProblem('Creating {args.title…', 'active', 'one', shape)).toContain('brace');
    expect(templateProblem('Creating }args.title{', 'active', 'one', shape)).toContain('brace');
    expect(templateProblem('   ', 'active', 'one', shape)).toBe('It is empty.');
    expect(templateProblem('One\nTwo', 'active', 'one', shape)).toContain('more than one line');
    expect(templateProblem('x'.repeat(121), 'active', 'one', shape)).toContain('longer');
    expect(templateProblem('Doing {{args.title}}', 'active', 'one', shape)).toContain('brace');
  });

  it('keeps output to the done words, args out of group words, and the count out of one-call words', () => {
    expect(templateProblem('Making {output.id}…', 'active', 'one', shape)).toContain('only the done words');
    expect(templateProblem('Creating {n} of {args.title}', 'active', 'many', shape)).toContain('only {fn} and {n}');
    expect(templateProblem('Creating {n}', 'active', 'one', shape)).toContain('several calls');
    expect(templateProblem('Doing {args}', 'active', 'one', shape)).toContain('name a field');
    expect(templateProblem('Doing {whatever}', 'active', 'one', shape)).toContain('not a placeholder');
  });

  it('refuses output fields when the action declares no output schema', () => {
    expect(templateProblem('Made {output.id}', 'done', 'one', { input: shape.input })).toContain('no field id');
  });
});

describe('checkActionTemplates', () => {
  it('keeps what passes, drops the rest with why, and skips what is not text', () => {
    const checked = checkActionTemplates({
      active: { one: ' Creating {args.title}… ', many: 'Creating {n} items…' },
      retry: { one: 'Trying {args.nope} again…', many: 42 },
      done: { one: 'Created {output.url}', many: 'Created {n} items' },
      failed: 'not an object',
    }, shape);
    expect(checked.templates).toEqual({
      active: { one: 'Creating {args.title}…', many: 'Creating {n} items…' },
      retry: {},
      done: { one: 'Created {output.url}', many: 'Created {n} items' },
      failed: {},
    });
    const why: unknown = expect.stringContaining('nope');
    expect(checked.dropped).toEqual([{ phase: 'retry', form: 'one', template: 'Trying {args.nope} again…', problem: why }]);
  });

  it('fills dropped forms with the generic words, so the status still resolves', () => {
    const checked = checkActionTemplates({ active: { one: 'Creating {args.title}…' } }, shape);
    const status = actionStatus(checked.templates, DEFAULT_STATUS);
    expect(status.active.many).toBe(DEFAULT_STATUS.active.many);
    const fn = QualifiedName.parse('mcp/tracker_create_item');
    expect(resolveStatus([status], 'active', { fn, args: { title: 'Fix login' } }).one).toBe('Creating Fix login…');
    expect(resolveStatus([status], 'failed', { fn, args: {} }).one).toBe('Tracker create item failed');
  });
});

describe('redaction', () => {
  it('knows secret field names and leaves ordinary ones', () => {
    for (const name of ['token', 'apiKey', 'api_key', 'access_token', 'Authorization', 'client-secret', 'password', 'PASSWD', 'x-api-key', 'refreshToken', 'privateKey']) {
      expect(isSecretName(name), name).toBe(true);
    }
    for (const name of ['keyword', 'title', 'monkey', 'tokenizer_name', 'author']) {
      expect(isSecretName(name), name).toBe(false);
    }
  });

  it('replaces secrets anywhere in the args, and bearer values', () => {
    expect(redactArgs({ title: 'a', auth: { token: 'abc', user: 'me' }, list: [{ password: 'p' }], header: 'Bearer abcdefghijkl' })).toEqual({
      title: 'a', auth: REDACTED, list: [{ password: REDACTED }], header: REDACTED,
    });
  });
});

describe('shortening', () => {
  it('cuts long strings and lists and caps depth', () => {
    const value = { text: 'x'.repeat(500), items: Array.from({ length: 30 }, (_, i) => i), deep: { a: { b: { c: { d: { e: 1 } } } } } };
    const short = shortenJson(value);
    expect(JSON.stringify(short)).toContain('300 more characters');
    expect(JSON.stringify(short)).toContain('20 more items');
    expect(JSON.stringify(short)).toContain('fields}');
  });

  it('keeps the end of plain text', () => {
    expect(tailOf('abcdef', 3)).toBe('…def');
    expect(shortenResult(`${'a'.repeat(1000)}THE END`, 10)).toBe('…aaaTHE END');
  });

  it('reads an MCP text result as its text, and JSON text as JSON', () => {
    expect(shortenResult({ text: `${'log line\n'.repeat(100)}done: 3 created` }, 20)).toBe('…line\ndone: 3 created');
    const json = shortenResult({ text: JSON.stringify({ items: Array.from({ length: 50 }, (_, i) => ({ id: i, body: 'y'.repeat(300) })) }) }, 400);
    expect(json.length).toBeLessThanOrEqual(401);
    expect(json.startsWith('{')).toBe(true);
  });

  it('holds JSON to about the size asked', () => {
    const big = Array.from({ length: 200 }, (_, i) => ({ id: i, name: `item ${String(i)}`, notes: 'z'.repeat(1000) }));
    expect(shortenResult(big, 300).length).toBeLessThanOrEqual(301);
    expect(shortenResult(undefined, 100)).toBe('(no result)');
  });

  it('makes a live line of a model answer', () => {
    expect(liveLine('  "Creating the issue…"  \nmore')).toBe('Creating the issue…');
    expect(liveLine('\n\n')).toBeUndefined();
    expect(liveLine('y'.repeat(200))?.length).toBe(120);
  });
});
