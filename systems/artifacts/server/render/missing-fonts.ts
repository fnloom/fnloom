/**
 * Chinese, Japanese and Korean letters on a bare Linux server. Our own fonts don't hold them, so Typst takes a font of
 * the machine; a server or container usually has none, and pages, PDFs and pictures then show empty boxes. fnloom
 * brings no such fonts (they are large), so when one is really missing the admins are told which package to install:
 * once in their inbox when the system starts, and on the config page's renderers check. Told once for the same missing
 * scripts, and again only when they came back and went missing later.
 */
import type { AdminNotice } from '@fnloom/core';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { undrawable } from '../import/letters.ts';

/** A few letters of each script looked for. */
const SAMPLE = '漢字 ひらがな カタカナ 한국어';

/** The font package of each Linux family, by `ID` or `ID_LIKE` in its os-release, and the command that installs it. */
const PACKAGES: ReadonlyArray<readonly [readonly string[], string]> = [
  [['debian', 'ubuntu'], 'sudo apt-get install fonts-noto-cjk'],
  [['fedora', 'rhel', 'centos'], 'sudo dnf install google-noto-sans-cjk-fonts'],
  [['alpine'], 'apk add font-noto-cjk'],
  [['arch'], 'sudo pacman -S noto-fonts-cjk'],
  [['suse', 'opensuse'], 'sudo zypper install noto-sans-cjk-fonts'],
];

/** How to install the fonts on the Linux an os-release describes. */
export function installWords(osRelease: string): string {
  const ids = [...osRelease.matchAll(/^(?:ID|ID_LIKE)=(.*)$/gm)].flatMap(([, value]) => (value ?? '').replaceAll(/["']/g, '').toLowerCase().split(/\s+/));
  const found = PACKAGES.find(([names]) => names.some((name) => ids.includes(name)));
  if (found !== undefined) { return `Install them on the machine (or in the image) the hub runs on: ${found[1]}`; }
  return 'Install the Noto CJK fonts on the machine (or in the image) the hub runs on: the package is fonts-noto-cjk on Debian and Ubuntu, google-noto-sans-cjk-fonts on Fedora, font-noto-cjk on Alpine';
}

/** What it needs of the machine. */
export interface FontMachine {
  readonly platform: NodeJS.Platform;
  /** The text of `/etc/os-release`; throws when it can't be read. */
  osRelease(): string;
  /** The scripts in a text whose letters can't be drawn here. */
  undrawable(text: string): Promise<string[]>;
}

const HERE: FontMachine = { platform: process.platform, osRelease: () => readFileSync('/etc/os-release', 'utf8'), undrawable: (text) => undrawable(text) };

/** Whether Chinese, Japanese and Korean can be drawn here, and telling the admins when not. */
export class MissingFonts {
  readonly #told: string;
  readonly #machine: FontMachine;

  /** `told`: the file that remembers what the admins were told. */
  constructor(told: string, machine: FontMachine = HERE) {
    this.#told = told;
    this.#machine = machine;
  }

  /** What is missing and what to install, in words; undefined when nothing is, or this isn't Linux. */
  async advice(): Promise<string | undefined> {
    return (await this.#look())?.words;
  }

  /** Tell the admins once what is missing. */
  async tell(notify: (notice: AdminNotice) => Promise<void>): Promise<void> {
    const found = await this.#look();
    if (found === undefined) { rmSync(this.#told, { force: true }); return; }
    if (this.#before() === found.missing) { return; }
    await notify({ title: 'Install fonts for Chinese, Japanese and Korean', body: found.words });
    writeFileSync(this.#told, found.missing);
  }

  #before(): string | undefined {
    try { return readFileSync(this.#told, 'utf8'); } catch { return undefined; }
  }

  async #look(): Promise<{ readonly missing: string; readonly words: string } | undefined> {
    if (this.#machine.platform !== 'linux') { return undefined; }
    const scripts = await this.#machine.undrawable(SAMPLE);
    if (scripts.length === 0) { return undefined; }
    let release = '';
    try { release = this.#machine.osRelease(); } catch { /* the general words then */ }
    const missing = scripts.join(', ');
    return { missing, words: `This server has no font for: ${missing}. PDFs, page pictures and slide pictures that artifacts makes show empty boxes for them. ${installWords(release)}. Then restart the hub.` };
  }
}
