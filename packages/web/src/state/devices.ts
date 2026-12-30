/**
 * A signed-in device in a few words, from what it said it was as it signed in (its user agent): "Chrome on Windows",
 * "Safari on iPhone", "The fnloom app on Mac", "The command line"; and the icon its row shows. A user agent can say
 * anything, so this is only a label: the list never trusts it for more.
 */
import type { IconName } from '../ui/icons.ts';

/** How a device's row names it. */
export interface DeviceWords {
  readonly name: string;
  readonly icon: Extract<IconName, 'monitor' | 'phone' | 'code'>;
}

/** Browsers, most specific first (Edge and Opera say Chrome too, Chrome says Safari). */
const BROWSERS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\bElectron\//, 'the fnloom app'],
  [/\bEdg(A|iOS|e)?\//, 'Edge'],
  [/\bOPR\//, 'Opera'],
  [/\bSamsungBrowser\//, 'Samsung Internet'],
  [/\b(Firefox|FxiOS)\//, 'Firefox'],
  [/\b(Headless)?(Chrome|CriOS|Chromium)\//, 'Chrome'],
  [/\bSafari\//, 'Safari'],
];

/** Systems, most specific first (an iPhone says "like Mac OS X", Android says Linux). */
const SYSTEMS: ReadonlyArray<readonly [RegExp, string, boolean]> = [
  [/\biPhone\b/, 'iPhone', true],
  [/\biPad\b/, 'iPad', true],
  [/\bAndroid\b/, 'Android', true],
  [/\bWindows\b/, 'Windows', false],
  [/\bCrOS\b/, 'ChromeOS', false],
  [/\b(Macintosh|Mac OS X)\b/, 'Mac', false],
  [/\bLinux\b/, 'Linux', false],
];

/** The words and icon for a device's user agent. */
export function deviceWords(agent: string): DeviceWords {
  const text = agent.trim();
  // the command line and scripts sign in with Node's own fetch
  if (/^(node|undici)\b/i.test(text)) return { name: 'The command line', icon: 'code' };
  const browser = BROWSERS.find(([pattern]) => pattern.test(text))?.[1];
  const system = SYSTEMS.find(([pattern]) => pattern.test(text));
  const icon = system?.[2] === true || /\bMobile\b/.test(text) ? 'phone' : 'monitor';
  if (browser === undefined && system === undefined) return { name: text === '' || text === 'unknown' ? 'An unknown device' : text.slice(0, 60), icon };
  const name = browser === undefined ? `A browser on ${system?.[1] ?? ''}` : system === undefined ? browser : `${browser} on ${system[1]}`;
  return { name: name.charAt(0).toUpperCase() + name.slice(1), icon };
}
