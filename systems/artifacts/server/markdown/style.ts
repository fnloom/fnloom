/**
 * `doc_style`: setting a document's page and look in its front matter. A value sets its key, null deletes it (the fn
 * takes those as `remove`: an optional arg given as null reads as not given), other keys and the text stay as they are. What the document couldn't read back is refused with what the key takes, and so
 * is an accent too pale to read.
 */
import { faintAccent, FRONT_KEYS, type FrontKey } from '../../shared/doc-look.ts';
import { readFront, setYaml } from './front.ts';
import { parseDoc } from './parse.ts';

/** What `doc_style` sets, as the keys take it. */
export type DocStyle = Partial<Readonly<Record<FrontKey, unknown>>>;

/** The new source, or what went wrong with which key. */
export type StyleResult = { readonly ok: true; readonly source: string } | { readonly ok: false; readonly key?: FrontKey; readonly problem: string };

/** Set a document's front matter keys. */
export function setDocStyle(source: string, style: DocStyle): StyleResult {
  if (FRONT_KEYS.every((key) => style[key] === undefined)) { return { ok: false, problem: 'Give at least one thing to change (theme, margins, footer…), or `remove` with the settings to take out.' }; }
  const node = parseDoc(source).tree.children[0];
  const block = node?.type === 'yaml' ? node : undefined;
  const set = setYaml(block?.value, style);
  if ('problem' in set) { return { ok: false, problem: set.problem }; }
  const { front, problems } = readFront(set.yaml);
  const wrong = problems.find((problem) => problem.key !== undefined && style[problem.key] !== undefined && style[problem.key] !== null);
  if (wrong?.key !== undefined) { return { ok: false, key: wrong.key, problem: wrong.message.replace('front matter ', '') }; }
  if (typeof style.accent === 'string' && front.accent !== undefined && faintAccent(front.accent)) {
    return { ok: false, key: 'accent', problem: `The accent ${front.accent} is too pale to read on white paper (contrast under 3:1): pick a darker one.` };
  }
  const body = source.slice(block?.position?.end.offset ?? 0).replace(/^(?:[ \t]*\r?\n)+/, '');
  return { ok: true, source: set.yaml === '' ? body : `---\n${set.yaml}---\n\n${body}` };
}
