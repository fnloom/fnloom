/**
 * The Windows installer's answers (`build/installer.nsh`): its pages write them to `installer.json` in the app's
 * profile folder, and the app reads them once, on its next start, then removes the file (a reinstall asks again).
 *
 *   background  "Keep fnloom running in the background" (`background.ts`)
 *   firewall    "Let phones and other devices on my network connect" (`firewall.ts`, `keepFirewallRule`)
 *
 * A page the installer didn't show (an update, a silent install) leaves its answer out.
 */
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { z } from 'zod';

export const InstallerChoices = z.object({
  background: z.boolean().optional(),
  firewall: z.boolean().optional(),
});
export type InstallerChoices = z.infer<typeof InstallerChoices>;

/** The answers in the file's text; none when it doesn't read. */
export function readInstallerChoices(text: string): InstallerChoices {
  try {
    const parsed = InstallerChoices.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data : {};
  } catch {
    return {};
  }
}

/** Read the file and remove it (the answers are applied once); none when there is no file. */
export function takeInstallerChoices(file: string): InstallerChoices {
  if (!existsSync(file)) return {};
  let text = '';
  try { text = readFileSync(file, 'utf8'); } catch { /* unreadable: no answers */ }
  rmSync(file, { force: true });
  return readInstallerChoices(text);
}
