/**
 * `npm run marketplace:shots [-- --only web,fs] [--no-build]`: each system's config page as the marketplace shows it,
 * desktop and light, saved into the system's own folder as `marketplace/config-desktop-light.png` and listed first in
 * its `system.json` `screenshots` (title "Config page"), so the package ships it and Browse systems shows it.
 *
 * It runs the `system-configs` ui-test feature on the mock hub (`ui-tests/mock.ts --configs`) with
 * `FNLOOM_UI_CONFIG_MARKETPLACE=true`, which shoots one state per system (`marketplaceShot`: the row marked
 * `marketplace`, else `filled`, else the first) at 1440×900 as the screen shows it, then re-encodes each shot as a
 * palette PNG (well under `MAX_MARKETPLACE_SCREENSHOT`). A system with no config (widgets) has no config page and gets
 * no shot. Systems kept outside this repository come in through `FNLOOM_UI_CONFIG_EXTRA` (`ui-tests/system-configs/extra.ts`)
 * and are written to their `folder`. The mock runs on ports 4383 (web) and 4384 (hub) unless
 * `FNLOOM_UI_MOCK_WEB_PORT` and `FNLOOM_UI_MOCK_HUB_PORT` say otherwise.
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { MARKETPLACE_CONFIG_SHOT, MAX_MARKETPLACE_SCREENSHOT } from '@fnloom/core';
import sharp from 'sharp';
import { z } from 'zod';
import { systemFolder } from '../ui-tests/system-configs/marketplace.ts';
import { CONFIG_SYSTEMS, hasConfig } from '../ui-tests/system-configs/systems.ts';

const { values } = parseArgs({ options: { only: { type: 'string' }, 'no-build': { type: 'boolean', default: false } } });
const ROOT = resolve(import.meta.dirname, '..');
const only = values.only?.split(',').map((name) => name.trim()).filter((name) => name !== '') ?? [];
const names = Object.entries(CONFIG_SYSTEMS).filter(([name, contract]) => hasConfig(contract) && (only.length === 0 || only.includes(name)) && name !== 'template').map(([name]) => name);

/** The title the config page's screenshot is listed with. */
const CONFIG_TITLE = 'Config page';

const code = await new Promise<number>((done) => {
  const child = spawn(process.execPath, ['--import', 'tsx', join(ROOT, 'ui-tests', 'mock.ts'), '--configs'], {
    stdio: 'inherit', cwd: ROOT,
    env: {
      ...process.env, FNLOOM_UI_CONFIG_MARKETPLACE: 'true', FNLOOM_UI_VIEWPORTS: 'desktop', FNLOOM_UI_CONFIGS: names.join(','),
      FNLOOM_UI_MOCK_WEB_PORT: process.env['FNLOOM_UI_MOCK_WEB_PORT'] ?? '4383', FNLOOM_UI_MOCK_HUB_PORT: process.env['FNLOOM_UI_MOCK_HUB_PORT'] ?? '4384',
      ...(values['no-build'] ? { FNLOOM_UI_MOCK_NO_BUILD: 'true' } : {}),
    },
  });
  child.on('exit', (exit) => { done(exit ?? 1); });
});
if (code !== 0) console.warn(`the shots run ended with ${String(code)}; writing the shots it made`);

/** Put the config shot first in a `system.json`'s `screenshots`, keeping the file's other fields as they are. */
function listShot(folder: string): void {
  const file = join(folder, 'system.json');
  const json = z.record(z.string(), z.unknown()).parse(JSON.parse(readFileSync(file, 'utf8')));
  const listed = z.array(z.object({ path: z.string() }).loose()).catch([]).parse(json['screenshots']);
  const rest = listed.filter((one) => one.path !== MARKETPLACE_CONFIG_SHOT);
  json['screenshots'] = [{ path: MARKETPLACE_CONFIG_SHOT, title: CONFIG_TITLE }, ...rest];
  writeFileSync(file, `${JSON.stringify(json, null, 2)}\n`);
}

let made = 0;
for (const name of names) {
  const shot = join(ROOT, 'ui-tests', 'shots', 'system-configs', name, 'desktop-marketplace.png');
  const folder = systemFolder(name);
  if (!existsSync(shot) || folder === undefined) { console.warn(`${name}: no shot${folder === undefined ? ' (no system folder)' : ''}`); continue; }
  const bytes = await sharp(readFileSync(shot)).png({ palette: true, quality: 90, compressionLevel: 9, effort: 10 }).toBuffer();
  if (bytes.byteLength > MAX_MARKETPLACE_SCREENSHOT) { console.warn(`${name}: ${String(Math.round(bytes.byteLength / 1024))} KB is over the ${String(MAX_MARKETPLACE_SCREENSHOT / 1024)} KB a screenshot may be`); continue; }
  mkdirSync(join(folder, 'marketplace'), { recursive: true });
  writeFileSync(join(folder, MARKETPLACE_CONFIG_SHOT), bytes);
  listShot(folder);
  made++;
  console.info(`${name}: ${MARKETPLACE_CONFIG_SHOT} (${String(Math.round(bytes.byteLength / 1024))} KB)`);
}
console.info(`marketplace shots: ${String(made)} of ${String(names.length)} systems`);
process.exitCode = made === names.length ? code : 1;
