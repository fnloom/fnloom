import { QualifiedName, RunId, type Json } from '@fnloom/core';
import { mount } from '@vue/test-utils';
import { describe, expect, it } from 'vitest';
import RunCard from '../components/RunCard.vue';
import { fileCodeOf, fileLanguage, MAX_HIGHLIGHTED } from './file-code.ts';
import { emptyRun, type RunView } from './runs.ts';

describe('fileLanguage', () => {
  it('names the language by extension, special names and aliases, and text when the name says nothing', () => {
    expect(['src/app.ts', 'a/b.vue', 'C:\\x\\main.py', 'lib.mjs', 'x.h', 'ci.yml', 'notes.txt', 'Dockerfile', 'build/Makefile', 'README', '.env'].map(fileLanguage))
      .toEqual(['ts', 'vue', 'py', 'js', 'c', 'yaml', 'text', 'dockerfile', 'make', 'text', 'dotenv']);
  });
});

describe('fileCodeOf', () => {
  it('finds a read file in the args and its text in the result', () => {
    expect(fileCodeOf({ path: 'src/a.ts', offset: 0 }, { text: 'const a = 1;', lines: 1, truncated: false })).toEqual({ path: 'src/a.ts', code: 'const a = 1;', language: 'ts' });
    expect(fileCodeOf({ file_path: 'x.rs' }, 'fn main() {}')).toEqual({ path: 'x.rs', code: 'fn main() {}', language: 'rs' });
    expect(fileCodeOf({ file: 'a.json' }, { content: '{}' })?.language).toBe('json');
  });

  it('leaves out runs that read no file or gave no text, and draws a huge file plain', () => {
    expect(fileCodeOf({ path: 'a.ts', text: 'x' }, { created: true })).toBeUndefined();
    expect(fileCodeOf({ query: 'a' }, { text: 'found' })).toBeUndefined();
    expect(fileCodeOf(undefined, 'x')).toBeUndefined();
    expect(fileCodeOf({ path: 'a.ts' }, { text: '' })).toBeUndefined();
    expect(fileCodeOf({ path: 'a.ts' }, 'x'.repeat(MAX_HIGHLIGHTED + 1))?.language).toBe('text');
  });
});

describe('a read run in the chat', () => {
  const read = (args: Json, result: Json): RunView => ({ ...emptyRun(RunId.parse('run_read'), QualifiedName.parse('fs/read'), 'done'), args, outcome: { status: 'done', result } });

  it("draws the file's text as highlighted code in its language, and other results in brief", () => {
    const card = mount(RunCard, { props: { run: read({ path: 'src/app.ts' }, { text: 'const answer = 42; // the answer', lines: 1, truncated: false }), now: 0, collapsed: false } });
    const code = card.get('[data-testid=run-file-code]');
    expect(code.find('.caption').text()).toBe('src/app.ts');
    expect(code.find('code').classes()).toContain('language-ts');
    expect(code.find('.tok-keyword').text()).toBe('const');
    expect(code.find('.tok-number').text()).toBe('42');
    expect(card.find('pre.brief').exists()).toBe(false);
    const other = mount(RunCard, { props: { run: read({ query: 'answer' }, 'just text'), now: 0, collapsed: false } });
    expect(other.find('[data-testid=run-file-code]').exists()).toBe(false);
    expect(other.get('pre.brief').text()).toBe('just text');
  });
});
