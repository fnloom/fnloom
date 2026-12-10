import { describe, expect, it } from 'vitest';
import { blocksText, fieldsOf, foldsOf, highlight, layoutSignature, parseSignature, typeText } from './signature.ts';

/** `hub/subagent`'s signature as the hub wrote it on the day of the screenshot (gin's `toCode`). */
const SUBAGENT = [
  'hub/subagent(obj{',
  '  /* The work to hand over, written as a message to a capable colleague. */ command: text{minLength=1, maxLength=20000},',
  '  limits?: obj{',
  '    /* The most it may spend on model calls, in US dollars (0.05 is five cents). */ maxSpend?: num{min=0},',
  '    /* The most tokens its model calls may use in all. */ maxTokens?: num{whole=true, min=1},',
  '    maxCalls?: num{whole=true, min=1}',
  '  },',
  '  agent?: text{pattern="^[a-z]+/[a-z_]+$"},',
  '  mode?: enum<text>{read, write},',
  '  files?: list<hub/LongText>{maxLength=20}',
  '}) → obj{answer: text, finished: bool, cost: nullable<num{min=0}>}',
].join('\n');

describe('parseSignature', () => {
  it('reads each arg with its doc, optional mark, type and options', () => {
    const sig = parseSignature(SUBAGENT);
    expect(sig?.fn).toBe('hub/subagent');
    expect(sig?.args.map((a) => a.name)).toEqual(['command', 'limits', 'agent', 'mode', 'files']);
    const [command, limits, agent, mode, files] = sig?.args ?? [];
    expect(command).toMatchObject({ optional: false, doc: 'The work to hand over, written as a message to a capable colleague.', type: { name: 'text', options: [{ key: 'minLength', value: '1', valueKind: 'number' }, { key: 'maxLength', value: '20000', valueKind: 'number' }] } });
    expect(limits?.optional).toBe(true);
    expect(limits?.type.fields?.map((f) => [f.name, f.optional, typeText(f.type)])).toEqual([
      ['maxSpend', true, 'num{min=0}'], ['maxTokens', true, 'num{whole=true, min=1}'], ['maxCalls', true, 'num{whole=true, min=1}'],
    ]);
    expect(agent?.type.options).toEqual([{ key: 'pattern', value: '"^[a-z]+/[a-z_]+$"', valueKind: 'string' }]);
    expect(typeText(mode?.type ?? { name: '', generics: [], options: [] })).toBe('enum<text>{read, write}');
    expect(files?.type).toMatchObject({ name: 'list', generics: [{ name: 'hub/LongText' }], options: [{ key: 'maxLength', value: '20' }] });
    expect(sig?.returns?.fields?.map((f) => f.name)).toEqual(['answer', 'finished', 'cost']);
  });

  it('reads the bare arg list and `{ }` returns some signatures use', () => {
    const sig = parseSignature('read(path: text, offset?: num, limit?: num) → { text: text, lines: num }');
    expect(sig?.args.map((a) => `${a.name}${a.optional ? '?' : ''}`)).toEqual(['path', 'offset?', 'limit?']);
    expect(sig?.returns?.fields?.map((f) => f.name)).toEqual(['text', 'lines']);
  });

  it('reads no args, nested generics and objs inside lists', () => {
    expect(parseSignature('hub/now() → timestamp')).toMatchObject({ args: [], returns: { name: 'timestamp' } });
    const sig = parseSignature('fs/list(obj{path: text}) → obj{entries: list<obj{path: text, type: enum<text>{file, folder}}>, series: map<text, num>}');
    const entries = sig?.returns?.fields?.[0];
    expect(fieldsOf(entries?.type ?? { name: '', generics: [], options: [] })?.map((f) => f.name)).toEqual(['path', 'type']);
    expect(typeText(entries?.type ?? { name: '', generics: [], options: [] }, true)).toBe('list<obj>');
  });

  it('gives undefined for text that is not a signature', () => {
    expect(parseSignature('not a signature at all')).toBeUndefined();
    expect(parseSignature('x(obj{a: }) → text')).toBeUndefined();
    expect(parseSignature('make(a: text) → {"name":"text"} trailing')).toBeUndefined();
  });
});

describe('layoutSignature', () => {
  it('puts each doc comment on its own line above its arg, one arg per line, types whole', () => {
    const sig = parseSignature(SUBAGENT);
    if (sig === undefined) { throw new Error('unread'); }
    expect(blocksText(layoutSignature(sig))).toBe([
      'hub/subagent(obj{',
      '  /* The work to hand over, written as a message to a capable colleague. */',
      '  command: text{minLength=1, maxLength=20000},',
      '  limits?: obj{',
      '    /* The most it may spend on model calls, in US dollars (0.05 is five cents). */',
      '    maxSpend?: num{min=0},',
      '    /* The most tokens its model calls may use in all. */',
      '    maxTokens?: num{whole=true, min=1},',
      '    maxCalls?: num{whole=true, min=1}',
      '  },',
      '  agent?: text{pattern="^[a-z]+/[a-z_]+$"},',
      '  mode?: enum<text>{read, write},',
      '  files?: list<hub/LongText>{maxLength=20}',
      '}) → obj{',
      '  answer: text,',
      '  finished: bool,',
      '  cost: nullable<num{min=0}>',
      '}',
    ].join('\n'));
  });

  it('keeps each type{options} as one unbreakable atom and folds nested objs', () => {
    const sig = parseSignature(SUBAGENT);
    if (sig === undefined) { throw new Error('unread'); }
    const blocks = layoutSignature(sig);
    expect(foldsOf(blocks).map((f) => [f.id, f.depth, f.count])).toEqual([['limits', 1, 3], ['→', 0, 3]]);
    const command = blocks.find((b) => b.kind === 'line' && b.segments.some((s) => 'text' in s && s.text === 'command'));
    const atoms = command?.kind === 'line' ? command.segments.filter((s) => 'atom' in s) : [];
    expect(atoms.map((a) => ('atom' in a ? a.atom.map((t) => t.text).join('') : ''))).toEqual(['text{minLength=1, maxLength=20000}']);
  });

  it('wraps an obj inside a generic in place: list<obj{ … }>{options}', () => {
    const sig = parseSignature('fs/list(obj{path: text}) → obj{entries: list<obj{/* Where. */ path: text, size: num}>{maxLength=5}}');
    if (sig === undefined) { throw new Error('unread'); }
    expect(blocksText(layoutSignature(sig))).toBe([
      'fs/list(obj{path: text}) → obj{',
      '  entries: list<obj{',
      '    /* Where. */',
      '    path: text,',
      '    size: num',
      '  }>{maxLength=5}',
      '}',
    ].join('\n'));
  });
});

describe('highlight', () => {
  it('colours each part of gin text by its role', () => {
    const kinds = highlight('f(obj{/* doc */ a?: num{min=1, whole=true}, b: "x"}) → hub/LongText').filter((t) => t.kind !== 'space' && t.kind !== 'punct');
    expect(kinds.map((t) => `${t.kind}:${t.text}`)).toEqual([
      'fn:f', 'type:obj', 'comment:/* doc */', 'name:a', 'optional:?', 'type:num', 'option:min', 'number:1', 'option:whole', 'literal:true', 'name:b', 'string:"x"', 'arrow:→', 'type:hub/LongText',
    ]);
  });
});
