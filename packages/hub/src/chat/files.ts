/**
 * Files attached to a message, as the model reads them (attached photos and documents reached the model
 * as a name and a hash, and it spent its turn searching for them). When a message
 * is sent each file is kept as a hub resource (`StoreTurnService`, `ChatDeps.files`), so its `<file>` block names the
 * resource's `uri` and the one fn that reads it (`read`): `hub/resource_send` shows a picture itself (to a model that
 * sees; for one that can't, `shown.ts` puts an `<image id>` block in the tag's place, asked about with
 * `hub/image_read`), `hub/resource_read` reads anything else as text (a PDF's pages, a spreadsheet's tables). A small
 * text file's text is in the block itself. Those readers join the turn's tools.
 *
 * A picture sent with marks (drawn with the app's markup component) carries them (`markup`) and the marked copy the
 * app made (`marked`). Both are kept beside the picture: the marks as a JSON resource (`markupUri`), the marked copy as
 * a picture (`markedUri`), and the model reads a `<markup>` block under the file's tag: the numbered notes
 * (`markupNotes`), where the marked copy is read, and the uri a fn that edits pictures from marks takes.
 */
import { cutMarker, markupNotes, QualifiedName, type ContentRef, type Markup, type MessagePart, type ResourceUri } from '@fnloom/core';
import type { ContentStore } from '../api/index.ts';
import type { ResourceLibrary, ResourceReader } from '../resources/index.ts';
import type { AttachedFiles } from './deps.ts';
import { escapeAttribute, escapeBody } from './support.ts';

type FilePart = Extract<MessagePart, { type: 'file' }>;

/** The hub fn that reads an attached file in one call: `hub/resource_send` shows a picture itself, `hub/resource_read` reads the rest. */
export function fileReader(mime: string): QualifiedName {
  return QualifiedName.parse(mime.startsWith('image/') ? 'hub/resource_send' : 'hub/resource_read');
}

/** The fns a message's kept files are read with (and `hub/resource_outline` for a long one), so they are in the turn's tools. */
export function fileReaders(parts: readonly MessagePart[]): QualifiedName[] {
  const kept = parts.flatMap((part) => (part.type === 'file' && part.uri !== undefined ? [part] : []));
  if (kept.length === 0) return [];
  return [...new Set([...kept.map((part) => fileReader(part.ref.mime)), QualifiedName.parse('hub/resource_read'), QualifiedName.parse('hub/resource_outline')])];
}

/**
 * A file as the model reads it: `<file name mime size uri read />`, the reader called with `{ "uri": … }`; a small text
 * file with its text inside (`truncated` when only its start is there). A file the hub could not keep has only its
 * content ref (`hash`), which `hub/resource_import` takes.
 */
export function fileTag(part: FilePart): string {
  const marks = part.markup === undefined ? '' : `\n${markupBlock(part.markup, part.markupUri, part.markedUri)}`;
  const base = `name="${escapeAttribute(part.name)}" mime="${escapeAttribute(part.ref.mime)}" size="${part.ref.size}"`;
  if (part.uri === undefined) return `<file ${base} hash="${part.ref.hash}" />${marks}`;
  const head = `<file ${base} uri="${escapeAttribute(part.uri)}" read="${fileReader(part.ref.mime)}"${part.truncated === true ? ' truncated="true"' : ''}`;
  if (part.text === undefined) return `${head} />${marks}`;
  // only the start is inside: the text ends with how much was cut and where the rest is read from
  const left = Math.max(0, part.ref.size - new TextEncoder().encode(part.text).length);
  const cut = part.truncated === true ? cutMarker(left, `read the rest with hub/resource_read, uri "${part.uri}", form "raw" and offset ${part.text.length}`, 'bytes') : '';
  return `${head}>${escapeBody(part.text + cut)}</file>`;
}

/**
 * The marks a person drew on an attached picture, as the model reads them under its `<file>` tag: `uri` is where the
 * marks are kept (a fn that edits pictures from marks, such as images/edit, takes it as its `markup`), `marked` the
 * picture with the marks drawn on and numbered (read with hub/resource_send), and inside, one line per numbered mark
 * with its note (`markupNotes`), and labels written on the picture.
 */
export function markupBlock(markup: Pick<Markup, 'shapes'>, markupUri: ResourceUri | undefined, markedUri: ResourceUri | undefined): string {
  const attrs = `${markupUri === undefined ? '' : ` uri="${escapeAttribute(markupUri)}"`}${markedUri === undefined ? '' : ` marked="${escapeAttribute(markedUri)}"`} marks="${markup.shapes.length}"`;
  const notes = markupNotes(markup);
  const lines = [
    'The person drew marks on the picture above to show what they mean.',
    ...(notes.length === 0 ? ['The marks have no notes: look at the marked copy for what they point at.'] : notes),
    ...(markedUri === undefined ? [] : [`The picture with these marks drawn on and numbered is read with hub/resource_send, uri "${markedUri}".`]),
    ...(markupUri === undefined ? [] : [`A fn that edits pictures from marks (such as images/edit, when it is offered) takes "${markupUri}" as its markup.`]),
  ];
  return `<markup${attrs}>\n${escapeBody(lines.join('\n'))}\n</markup>`;
}

/** Whether a file is text the model can read in the message (plain text, markdown, CSV, JSON, XML, code). */
export function isTextFile(mime: string, name: string): boolean {
  if (mime.startsWith('text/')) return true;
  if (/^application\/(json|xml|csv|x-yaml|yaml|toml|x-ndjson)\b/.test(mime)) return true;
  return mime === 'application/octet-stream' && /\.(txt|md|csv|tsv|json|ya?ml|toml|xml|log)$/i.test(name);
}

/** What `resourceFiles` uses of the resources module. */
export interface FileResources {
  readonly library: Pick<ResourceLibrary, 'import'>;
  readonly reader: Pick<ResourceReader, 'read'>;
}

/** The folder a hub resource is kept in, as `import` takes it (`uploads/2026-12-03` of `hub://resources/uploads/2026-12-03/cat.png`). */
function folderOf(uri: ResourceUri): string | undefined {
  const match = /^hub:\/\/resources\/(.+)\/[^/]+$/.exec(uri);
  return match?.[1];
}

/** A file's name without its extension (`cat` of `cat.png`). */
function stem(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(0, dot) : name;
}

/**
 * `ChatDeps.files` on the resources module: a file is imported as a hub upload (`hub://resources/uploads/<day>/<name>`)
 * as its sender, and a text file's raw text read back, up to `maxChars`. A picture's marks are kept beside it as
 * `<name>.markup.json` (written to the content store) and its marked copy as `<name>.marked.<ext>`.
 */
export function resourceFiles(resources: () => FileResources, content: () => Pick<ContentStore, 'put'>): AttachedFiles {
  return {
    async keep(file, who, maxChars) {
      const asking = { actor: who.actor, session: who.session };
      const record = await resources().library.import({ content: file.ref, name: file.name }, asking);
      if (file.markup !== undefined) {
        const folder = folderOf(record.uri);
        const at = folder === undefined ? {} : { path: folder };
        const json = await content().put(new TextEncoder().encode(JSON.stringify(file.markup)), 'application/json');
        const markup = await resources().library.import({ content: json, name: `${stem(file.name)}.markup.json`, ...at }, asking, { trusted: true });
        const marked = file.marked === undefined ? undefined : await resources().library.import({ content: file.marked, name: `${stem(file.name)}.marked.${extensionOf(file.marked)}`, ...at }, asking);
        return { uri: record.uri, markupUri: markup.uri, ...(marked === undefined ? {} : { markedUri: marked.uri }) };
      }
      if (maxChars === 0 || !isTextFile(file.ref.mime, file.name)) return { uri: record.uri };
      const read = await resources().reader.read({ uri: record.uri, form: 'raw', maxChars }, asking);
      return { uri: record.uri, text: read.text, ...(read.truncated ? { truncated: true } : {}) };
    },
  };
}

/** The file extension a picture's type takes (`png` for `image/png`). */
function extensionOf(ref: ContentRef): string {
  const sub = ref.mime.split('/')[1]?.split(/[+;]/)[0] ?? '';
  return sub === 'jpeg' ? 'jpg' : sub === 'svg' ? 'svg' : /^[a-z0-9]{2,5}$/.test(sub) ? sub : 'png';
}
