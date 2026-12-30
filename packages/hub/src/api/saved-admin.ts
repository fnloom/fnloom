/**
 * The admin account `fnloom start` keeps for the command line: `<data>/admin.json` (`{ url, email, password }`,
 * readable by its owner only; the CLI's `ADMIN_FILE`), which `fnloom start` and the hub commands sign in with. When
 * that account's password changes (Settings › Account, or `fnloom reset-password`), the file follows, so they keep
 * signing in. A hub with no such file (its admin came from `FNLOOM_ADMIN_*` or the setup page) is left as it is.
 */
import { chmod, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { normalEmail } from './identities.ts';

/** The file's name in the data folder (the CLI's `ADMIN_FILE`). */
export const SAVED_ADMIN_FILE = 'admin.json';

/** What the file holds; anything else in it is kept as it is. */
const SavedAdmin = z.looseObject({ url: z.string(), email: z.string(), password: z.string() });

/**
 * Put `password` in the data folder's saved admin account when it is for `email`. True when the file changed; false
 * when there is no file, it doesn't read, or it is for someone else.
 */
export async function followSavedAdmin(data: string, email: string, password: string): Promise<boolean> {
  const file = join(data, SAVED_ADMIN_FILE);
  let saved: z.infer<typeof SavedAdmin>;
  try {
    const parsed = SavedAdmin.safeParse(JSON.parse(await readFile(file, 'utf8')));
    if (!parsed.success) return false;
    saved = parsed.data;
  } catch {
    return false;
  }
  if (normalEmail(saved.email) !== normalEmail(email)) return false;
  await writeFile(file, `${JSON.stringify({ ...saved, password }, null, 2)}\n`, { mode: 0o600 });
  // a file that was already there keeps its mode on write: make sure it is still the owner's only
  await chmod(file, 0o600);
  return true;
}
