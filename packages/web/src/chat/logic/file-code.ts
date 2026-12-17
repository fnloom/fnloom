/**
 * A run that read a file and gave back its text (fs/read, and any fn shaped like it: a path in its args, the text in
 * its result) draws that text as code, coloured by the file's language. Pure, so it is tested alone.
 */
import { systemPagePath, type Json } from '@fnloom/core';

/** A file's text, read by a run, to draw as code. */
export interface FileCode {
  readonly path: string;
  readonly code: string;
  /** The highlighter's language for it ('text' when its name says nothing). */
  readonly language: string;
}

/** The args that name the file a run read, in the order looked for. */
const PATH_ARGS = ['path', 'file', 'file_path', 'filePath', 'filename'] as const;
/** The result fields that hold the file's text. */
const TEXT_FIELDS = ['text', 'content', 'contents'] as const;
/** Past this, the text draws plain: colouring a huge file would stall the chat for little. */
export const MAX_HIGHLIGHTED = 200_000;

/** Extensions whose language goes by another name (the rest are the highlighter's own names or aliases: ts, py, rs, go). */
const EXTENSION_LANGUAGE: Readonly<Record<string, string>> = {
  mjs: 'js', cjs: 'js', mts: 'ts', cts: 'ts', h: 'c', hpp: 'cpp', hh: 'cpp', cc: 'cpp', cxx: 'cpp', yml: 'yaml', htm: 'html',
  txt: 'text', log: 'text', text: 'text', svg: 'xml', jsonl: 'json', ndjson: 'json', ps1: 'powershell', psm1: 'powershell',
  bat: 'bat', cmd: 'bat', zsh: 'sh', bash: 'sh', fish: 'fish', gradle: 'groovy', tf: 'hcl', env: 'dotenv',
};
/** Files known by their whole name. */
const NAME_LANGUAGE: Readonly<Record<string, string>> = {
  dockerfile: 'dockerfile', makefile: 'make', gnumakefile: 'make', '.env': 'dotenv', '.gitignore': 'text', '.npmrc': 'ini', '.editorconfig': 'ini',
};

/** The highlighter's language for a file, by its name ('text' when its name says nothing). */
export function fileLanguage(path: string): string {
  const name = (path.split(/[\\/]/).at(-1) ?? '').toLowerCase();
  const named = NAME_LANGUAGE[name];
  if (named !== undefined) { return named; }
  if (name.startsWith('dockerfile.')) { return 'dockerfile'; }
  const dot = name.lastIndexOf('.');
  if (dot <= 0) { return 'text'; }
  const extension = name.slice(dot + 1);
  return EXTENSION_LANGUAGE[extension] ?? extension;
}

/** The file a run read and its text, when its args name a file and its result is that file's text; else undefined. */
export function fileCodeOf(args: Json | undefined, result: Json | undefined): FileCode | undefined {
  if (args === undefined || args === null || typeof args !== 'object' || Array.isArray(args)) { return undefined; }
  const path = PATH_ARGS.map((key) => args[key]).find((value): value is string => typeof value === 'string' && value.trim() !== '');
  if (path === undefined) { return undefined; }
  const code = typeof result === 'string' ? result
    : result !== null && result !== undefined && typeof result === 'object' && !Array.isArray(result)
      ? TEXT_FIELDS.map((key) => result[key]).find((value): value is string => typeof value === 'string')
      : undefined;
  if (code === undefined || code === '') { return undefined; }
  return { path, code, language: code.length > MAX_HIGHLIGHTED ? 'text' : fileLanguage(path) };
}

/** The fs system's Files page (`/s/fs/files`), where "Open in files" goes; the chat offers it only when the hub lists it. */
export const FILES_PAGE = { system: 'fs', segment: 'files' } as const;

/** A file to open on the Files page: the machine (fs instance) it is on, its path as the fn named it, and lines to mark. */
export interface FileSpot {
  readonly instance?: string | undefined;
  readonly path: string;
  readonly lines?: { readonly start: number; readonly end: number } | undefined;
}

/**
 * The link that opens a file on the Files page: the machine (`on`), the path as the fn took it (`find`: the page asks
 * the machine where that is, under the same rules as every read) and the lines to mark (`line=12` or `line=12-18`).
 */
export function filesPageLink(spot: FileSpot): string {
  const query = new URLSearchParams();
  if (spot.instance !== undefined) { query.set('on', spot.instance); }
  query.set('find', spot.path);
  if (spot.lines !== undefined) { query.set('line', spot.lines.start === spot.lines.end ? String(spot.lines.start) : `${String(spot.lines.start)}-${String(spot.lines.end)}`); }
  return `${systemPagePath(FILES_PAGE.system, FILES_PAGE.segment)}?${query.toString()}`;
}

/** The line a read started at, when it read a window further in (`offset`, counted from 0). */
export function readLine(args: Json | undefined): number | undefined {
  if (args === undefined || args === null || typeof args !== 'object' || Array.isArray(args)) { return undefined; }
  const offset = args['offset'];
  return typeof offset === 'number' && Number.isInteger(offset) && offset > 0 ? offset + 1 : undefined;
}
