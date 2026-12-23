/** Bytes to text by their byte order mark. */

/** The encoding a byte order mark at the start says, if there is one. */
function markOf(bytes: Uint8Array): 'utf-16le' | 'utf-16be' | undefined {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) { return 'utf-16le'; }
  return bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be' : undefined;
}

/** Bytes as text, in the encoding their byte order mark says (else UTF-8). */
export function decodeText(bytes: Uint8Array): string {
  return new TextDecoder(markOf(bytes) ?? 'utf-8').decode(bytes);
}

/** How many leading bytes are checked for a NUL byte, the sign of a binary file. */
const SNIFF_BYTES = 8_000;

/** Whether bytes look binary: a NUL byte near the start of what isn't marked as UTF-16. */
export function isBinary(bytes: Uint8Array): boolean {
  return markOf(bytes) === undefined && bytes.subarray(0, SNIFF_BYTES).includes(0);
}
