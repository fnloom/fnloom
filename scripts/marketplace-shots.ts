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
 *
 * A system with pages of its own can list shots of them too (`PAGE_SHOTS`): the script runs the ui-test feature that
 * shoots those pages on the mock's samples (desktop; the feature shoots light and dark, the light ones are kept),
 * re-encodes each the same way into `marketplace/<name>-desktop-light.png`, and lists them after the config page, in
 * the table's order. A `system.json` lists at most ten screenshots (`SystemPackageManifest`, and fnloom.com's too).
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

/** One shot of a system's own pages: the feature's shot (light, desktop), its file name and title in the listing. */
interface PageShot { readonly shot: string; readonly name: string; readonly title: string; /** Another feature that makes this shot. */ readonly feature?: string }
/** The shots of systems' own pages, by system: the ui-test feature that makes them, and which to keep. */
const PAGE_SHOTS: Readonly<Record<string, { readonly feature: string; readonly shots: readonly PageShot[] }>> = {
  tasks: {
    feature: 'tasks-pages',
    shots: [
      { shot: 'home', name: 'home', title: 'Tasks home: your boards and what needs you' },
      { shot: 'task-page', name: 'task', title: 'A task: its details, subtasks and runs' },
      { shot: 'list', name: 'list', title: 'List: the board\'s tasks, filtered and sorted' },
      { shot: 'tree', name: 'tree', title: 'Tree: parents and their children' },
      { shot: 'board-lanes', name: 'board', title: 'Board: columns by state, lanes by assignee' },
      { shot: 'graph', name: 'graph', title: 'Graph: dependencies and the critical path' },
      { shot: 'gantt', name: 'gantt', title: 'Gantt: when each task runs, the critical path in red' },
    ],
  },
  widgets: {
    feature: 'widgets-charts',
    shots: [
      { shot: 'gantt', name: 'gantt', title: 'Gantt: a plan with dependencies and its critical path', feature: 'widgets-gantt' },
      { shot: 'network', name: 'network', title: 'Network: tasks coloured by state, sized by estimate', feature: 'widgets-gantt' },
      { shot: 'time', name: 'time', title: 'A line chart over time, with averages and labels' },
    ],
  },
  hooks: {
    feature: 'events-pages',
    shots: [
      { shot: 'hooks', name: 'hooks', title: 'Your hooks: what each reacts to and does' },
      { shot: 'builder-when', name: 'builder-when', title: 'Builder: pick the event to react to' },
      { shot: 'builder-do', name: 'builder-do', title: 'Builder: the fn to run, args from the event' },
      { shot: 'hook', name: 'hook', title: 'A hook: each firing and the event behind it' },
      { shot: 'my-events', name: 'my-events', title: 'My events: what happened, to react to' },
    ],
  },
};
const pageSystems = Object.keys(PAGE_SHOTS).filter((name) => only.length === 0 || only.includes(name));

/** Run the mock with these settings; its exit code. */
function runMock(args: readonly string[], extra: Readonly<Record<string, string>>): Promise<number> {
  return new Promise<number>((done) => {
    const child = spawn(process.execPath, ['--import', 'tsx', join(ROOT, 'ui-tests', 'mock.ts'), ...args], {
      stdio: 'inherit', cwd: ROOT,
      env: {
        ...process.env, FNLOOM_UI_VIEWPORTS: 'desktop', ...extra,
        FNLOOM_UI_MOCK_WEB_PORT: process.env['FNLOOM_UI_MOCK_WEB_PORT'] ?? '4383', FNLOOM_UI_MOCK_HUB_PORT: process.env['FNLOOM_UI_MOCK_HUB_PORT'] ?? '4384',
        ...(values['no-build'] ? { FNLOOM_UI_MOCK_NO_BUILD: 'true' } : {}),
      },
    });
    child.on('exit', (exit) => { done(exit ?? 1); });
  });
}

const code = names.length === 0 ? 0 : await runMock(['--configs'], { FNLOOM_UI_CONFIG_MARKETPLACE: 'true', FNLOOM_UI_CONFIGS: names.join(',') });
if (code !== 0) console.warn(`the config shots run ended with ${String(code)}; writing the shots it made`);
const features = [...new Set(pageSystems.flatMap((name) => [PAGE_SHOTS[name]?.feature ?? '', ...(PAGE_SHOTS[name]?.shots ?? []).map((one) => one.feature ?? '')]))].filter((feature) => feature !== '');
const pagesCode = features.length === 0 ? 0 : await runMock([], { FNLOOM_UI_ONLY: features.join(',') });
if (pagesCode !== 0) console.warn(`the page shots run ended with ${String(pagesCode)}; writing the shots it made`);

/** A shot as a palette PNG, or undefined (with a warning) when it is missing or too big. */
async function squeezed(label: string, shot: string): Promise<Buffer | undefined> {
  if (!existsSync(shot)) { console.warn(`${label}: no shot`); return undefined; }
  const bytes = await sharp(readFileSync(shot)).png({ palette: true, quality: 90, compressionLevel: 9, effort: 10 }).toBuffer();
  if (bytes.byteLength > MAX_MARKETPLACE_SCREENSHOT) { console.warn(`${label}: ${String(Math.round(bytes.byteLength / 1024))} KB is over the ${String(MAX_MARKETPLACE_SCREENSHOT / 1024)} KB a screenshot may be`); return undefined; }
  return bytes;
}

/**
 * List a system's shots in its `system.json`'s `screenshots`: the config shot first (when there is one), then its page
 * shots in order, then any others it lists, keeping the file's other fields as they are.
 */
function listShots(folder: string, shots: readonly { readonly path: string; readonly title: string }[]): void {
  const file = join(folder, 'system.json');
  const json = z.record(z.string(), z.unknown()).parse(JSON.parse(readFileSync(file, 'utf8')));
  const listed = z.array(z.object({ path: z.string() }).loose()).catch([]).parse(json['screenshots']);
  const rest = listed.filter((one) => !shots.some((shot) => shot.path === one.path));
  json['screenshots'] = [...shots, ...rest];
  writeFileSync(file, `${JSON.stringify(json, null, 2)}\n`);
}

let made = 0;
let missed = 0;
for (const name of [...new Set([...names, ...pageSystems])]) {
  const folder = systemFolder(name);
  if (folder === undefined) { console.warn(`${name}: no system folder`); missed++; continue; }
  mkdirSync(join(folder, 'marketplace'), { recursive: true });
  const shots: { path: string; title: string }[] = [];
  if (names.includes(name)) {
    const bytes = await squeezed(`${name} config`, join(ROOT, 'ui-tests', 'shots', 'system-configs', name, 'desktop-marketplace.png'));
    if (bytes === undefined) { missed++; } else {
      writeFileSync(join(folder, MARKETPLACE_CONFIG_SHOT), bytes);
      shots.push({ path: MARKETPLACE_CONFIG_SHOT, title: CONFIG_TITLE });
      made++;
      console.info(`${name}: ${MARKETPLACE_CONFIG_SHOT} (${String(Math.round(bytes.byteLength / 1024))} KB)`);
    }
  }
  const pages = pageSystems.includes(name) ? PAGE_SHOTS[name] : undefined;
  for (const page of pages?.shots ?? []) {
    const path = `marketplace/${page.name}-desktop-light.png`;
    const bytes = await squeezed(`${name} ${page.name}`, join(ROOT, 'ui-tests', 'shots', page.feature ?? pages?.feature ?? '', `desktop-${page.shot}-light.png`));
    if (bytes === undefined) { missed++; continue; }
    writeFileSync(join(folder, path), bytes);
    shots.push({ path, title: page.title });
    made++;
    console.info(`${name}: ${path} (${String(Math.round(bytes.byteLength / 1024))} KB)`);
  }
  if (shots.length > 0) listShots(folder, shots);
}
console.info(`marketplace shots: ${String(made)} made, ${String(missed)} missing`);
process.exitCode = missed === 0 ? (code !== 0 ? code : pagesCode) : 1;
