/**
 * The scan of a marketplace package's code, for the admin's review before it installs: every JavaScript file in the
 * package (its server bundle, its client build, anything else it carries), read as text. It lists the Node built-ins
 * the code imports or requires (the risky ones as concerns), imports and requires of a computed name, `eval` and
 * `new Function`, and the literal URLs and hosts it holds, each concern with its file and line, plus the code's size.
 * The same report the install card shows for a folder fs builds (`scanBundle` in @fnloom/build, which parses the
 * bundle); this one matches the text, since the hub carries no parser. A report, not a guarantee.
 */
import { builtinModules } from 'node:module';
import type { ScanConcern, ScanReport } from '@fnloom/core';

/** Built-ins that reach past the process's own data (`RISKY_BUILTINS` in @fnloom/build). */
const RISKY: ReadonlySet<string> = new Set(['child_process', 'cluster', 'dgram', 'dns', 'fs', 'http', 'http2', 'https', 'net', 'tls', 'vm', 'worker_threads']);
const BUILTINS: ReadonlySet<string> = new Set(builtinModules.map((name) => name.replace(/^node:/, '')));
const URL_PATTERN = /\bhttps?:\/\/[^\s'"`<>()\\]+/g;
/** `import … from 'x'`, `import 'x'`, `export … from 'x'`, `import('x')`, `require('x')`. */
const MODULE_USE = /(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*|\bimport\s+)(['"`])([^'"`\n]+)\1/g;
const DYNAMIC_IMPORT = /\bimport\s*\(\s*(?!['"`]|\))/g;
const DYNAMIC_REQUIRE = /(?<![.\w$])require\s*\(\s*(?!['"`]|\))/g;
const EVAL = /(?<![.\w$])eval\s*\(/g;
const NEW_FUNCTION = /\bnew\s+Function\s*\(/g;
/** The most characters of a line of concern kept, and the most concerns listed. */
const CODE_CHARS = 160;
const MAX_CONCERNS = 200;

/** The files the scan reads. */
export const isScript = (path: string): boolean => /\.(?:m?js|cjs)$/i.test(path);

/** A module name as a built-in (`node:fs/promises` → `fs/promises`), when it is one. */
function builtinOf(specifier: string): string | undefined {
  const name = specifier.replace(/^node:/, '');
  return BUILTINS.has(name) || BUILTINS.has(name.split('/')[0] ?? '') ? name : undefined;
}

/** Scan the package's script files. */
export function scanScripts(files: ReadonlyArray<{ readonly path: string; readonly bytes: Uint8Array }>): ScanReport {
  const builtins = new Set<string>();
  const urls = new Set<string>();
  const concerns: ScanConcern[] = [];
  let size = 0;
  for (const file of files.filter((one) => isScript(one.path))) {
    size += file.bytes.byteLength;
    const code = Buffer.from(file.bytes).toString('utf8');
    const starts = [0];
    for (let at = code.indexOf('\n'); at !== -1; at = code.indexOf('\n', at + 1)) starts.push(at + 1);
    const lineOf = (index: number): number => {
      let low = 0;
      let high = starts.length - 1;
      while (low < high) {
        const mid = (low + high + 1) >> 1;
        if ((starts[mid] ?? 0) <= index) low = mid; else high = mid - 1;
      }
      return low + 1;
    };
    const concern = (index: number, kind: ScanConcern['kind'], detail: string): void => {
      const line = lineOf(index);
      const start = starts[line - 1] ?? 0;
      const end = code.indexOf('\n', start);
      // a minified bundle is one long line: keep the code around the match
      const text = code.slice(start, end === -1 ? undefined : end);
      const from = Math.max(0, index - start - 40);
      concerns.push({ kind, line, detail: `${file.path}: ${detail}`, code: text.slice(from, from + CODE_CHARS).trim() });
    };
    for (const match of code.matchAll(MODULE_USE)) {
      const builtin = builtinOf(match[2] ?? '');
      if (builtin === undefined) continue;
      builtins.add(builtin);
      if (RISKY.has(builtin.split('/')[0] ?? '')) concern(match.index, 'builtin', builtin);
    }
    for (const match of code.matchAll(DYNAMIC_IMPORT)) concern(match.index, 'dynamic-import', 'import() of a computed name');
    for (const match of code.matchAll(DYNAMIC_REQUIRE)) concern(match.index, 'dynamic-require', 'require() of a computed name');
    for (const match of code.matchAll(EVAL)) concern(match.index, 'eval', 'eval()');
    for (const match of code.matchAll(NEW_FUNCTION)) concern(match.index, 'new-function', 'new Function()');
    for (const match of code.matchAll(URL_PATTERN)) urls.add(match[0]);
  }
  const hosts = new Set<string>();
  for (const url of urls) {
    try {
      hosts.add(new URL(url).host);
    } catch {
      // not a URL after all
    }
  }
  return { size, builtins: [...builtins].sort(), concerns: concerns.slice(0, MAX_CONCERNS), urls: [...urls].sort(), hosts: [...hosts].sort() };
}
