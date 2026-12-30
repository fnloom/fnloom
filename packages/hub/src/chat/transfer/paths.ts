/** File names in chat exports: safe on every system, and where a file sits inside an export zip. */
import type { ContentRef } from '@fnloom/core';

/** A name safe as a file name on every system: no path or reserved characters, one line, at most 80 characters. */
export function safeFileName(name: string, fallback = 'chat'): string {
  // eslint-disable-next-line no-control-regex -- control characters are exactly what a file name can't hold
  const cleaned = name.replace(/[\u0000-\u001f<>:"/\\|?*\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().replace(/^\.+/, '').slice(0, 80).trim();
  return cleaned === '' ? fallback : cleaned;
}

/** Where a file sits inside a zip: `files/<hash's first 12>/<name>`. */
export function zipFilePath(ref: ContentRef, name: string): string {
  return `files/${ref.hash.slice(0, 12)}/${safeFileName(name, 'file')}`;
}
