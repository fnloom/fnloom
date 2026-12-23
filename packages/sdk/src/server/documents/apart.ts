/**
 * Documents read outside this process. Word, Excel and PDF files (and whatever else is packed: zips, other office
 * formats) can cost far more to read than their size says, and what goes wrong in a parser can end the process it runs
 * in, so a registry given `apart` hands each one to a process of its own (`file-process/`), which reads it with a plain
 * registry and sends the result back. Everything else is read here as before.
 */
import type { ParsedResource, ResourceRegistry, ResourceSource, ResourceVersion } from '@aeye/resources';
import { resourceVersionSchema } from '@aeye/resources/versions';
import { z } from 'zod';
import { FileJobError, serveFileJob, type ChildSettings, type FileJobs } from '../file-process/index.ts';
import { DocumentError } from './limits.ts';

/** The types read apart, by the names the registry gives them. */
const PACKED: ReadonlySet<string> = new Set(['docx', 'doc', 'excel', 'pdf', 'pptx', 'ppt', 'odt', 'ods', 'odp', 'epub', 'zip']);
/** How they start: a zip, an old Office file, a pdf. */
const STARTS = [[0x50, 0x4b, 0x03, 0x04], [0x50, 0x4b, 0x05, 0x06], [0xd0, 0xcf, 0x11, 0xe0], [0x25, 0x50, 0x44, 0x46]];
/** A yaml alias: each use is written out in full, so a few of them can make a very long text. */
const ALIAS = /(?:^|[\s[{,:])\*[^\s*]/m;

/** Whether a file must be read apart: by the type it is said to be, or by what its bytes are. */
export function readsApart(type: string | undefined, bytes?: Uint8Array): boolean {
  if (type !== undefined && PACKED.has(type)) { return true; }
  if (bytes === undefined) { return false; }
  return STARTS.some((start) => start.every((byte, i) => bytes[i] === byte)) || (type === 'yaml' && ALIAS.test(new TextDecoder().decode(bytes)));
}

const DocumentJob = z.object({
  /** `convert`: the version made of it. `parse`: its text, links and parts. */
  want: z.enum(['convert', 'parse']),
  source: z.object({
    location: z.string(), type: z.string(), name: z.exactOptional(z.string()), mimeType: z.exactOptional(z.string()), modifiedAt: z.exactOptional(z.number()), size: z.exactOptional(z.number()),
    input: z.instanceof(Uint8Array),
  }),
});

function isParsed(value: unknown): value is ParsedResource {
  return typeof value === 'object' && value !== null && 'location' in value && 'type' in value && 'parts' in value && Array.isArray(value.parts) && 'links' in value && Array.isArray(value.links);
}

/** An error from the other side as its own kind again. */
function thrown(error: unknown): unknown {
  return error instanceof FileJobError && error.name === 'DocumentError' ? new DocumentError(error.message) : error;
}

/** Have `registry` read packed files with `files`; `bytesOf` collects a source's bytes. */
export function readingApart(registry: ResourceRegistry, files: FileJobs, bytesOf: (input: ResourceSource['input']) => Promise<Uint8Array>): ResourceRegistry {
  const parse = registry.parseSource.bind(registry);
  const convert = registry.convertSource.bind(registry);
  const ask = async (want: 'convert' | 'parse', source: ResourceSource, signal: AbortSignal | undefined): Promise<unknown> => {
    const { location, type, name, mimeType, modifiedAt, size } = source;
    try {
      return await files.run({ want, source: { location, type, name, mimeType, modifiedAt, size, input: await bytesOf(source.input) } }, signal);
    } catch (error) {
      signal?.throwIfAborted();
      throw thrown(error);
    }
  };
  const apart = (source: ResourceSource): boolean => readsApart(source.type, source.input instanceof Uint8Array ? source.input : undefined);
  registry.parseSource = async (source, options = {}) => {
    if (!apart(source)) { return parse(source, options); }
    const made = await ask('parse', source, options.signal);
    if (!isParsed(made)) { throw new DocumentError('It gave nothing that can be read.'); }
    // what the caller knew of it stayed here
    return source.metadata === undefined ? made : { ...made, metadata: { ...source.metadata, ...made.metadata } };
  };
  registry.convertSource = async (source, options = {}): Promise<ResourceVersion | undefined> => {
    if (!apart(source)) { return convert(source, options); }
    const made = await ask('convert', source, options.signal);
    return made === undefined ? undefined : resourceVersionSchema.parse(made);
  };
  return registry;
}

/** Do one document's job in the process started for it, with `registry`. */
export function serveDocumentJob(settings: ChildSettings, registry: ResourceRegistry): void {
  serveFileJob(settings, async (job) => {
    const { want, source } = DocumentJob.parse(job);
    return want === 'parse' ? registry.parseSource(source) : registry.convertSource(source);
  });
}
