/**
 * `npm run dictation:live`: a live check of streamed dictation through the real browser path. A temporary hub on port
 * 4391 (its own data and working folder, so no repository `.env` and none of the shell's FNLOOM_* settings reach it),
 * with OpenAI from `OPENAI_API_KEY` and the dictation role on `FNLOOM_LIVE_DICTATION_MODEL` (default
 * `gpt-live-transcribe`). A short speech clip is made once with OpenAI's TTS (kept in the OS temp folder), headless
 * Chrome takes it as its microphone (`--use-file-for-fake-audio-capture`), the script clicks the composer's mic, waits
 * for the live text, stops, and reports: the time to the first partial text (from the click, and from when the speech
 * starts, one second into the clip), whether partial text came before stop, the final text in the draft, and the
 * dictation's model call (model, status, seconds, cost). It needs `npm run build -w @fnloom/web` first.
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import puppeteer from 'puppeteer';
import { pcm16Wav } from '@aeye/ai';
import { fsConfig, startStack } from './stack.ts';

const PORT = 4391;
const MODEL = process.env['FNLOOM_LIVE_DICTATION_MODEL'] ?? 'gpt-live-transcribe';
const TEXT = 'Please remind me to water the tomatoes on Saturday morning, and add milk and eggs to the shopping list.';
const ADMIN = { email: 'dictation@example.com', password: 'dictation live check' };
const key = process.env['OPENAI_API_KEY'];
if (key === undefined || key === '') {
  console.error('OPENAI_API_KEY is not set.');
  process.exit(1);
}
// the shell's own hub settings stay out of the temporary hub
for (const name of Object.keys(process.env)) { if (name.startsWith('FNLOOM_')) { Reflect.deleteProperty(process.env, name); } }

/** The speech clip: OpenAI TTS as 24 kHz PCM, with a second of silence each side, as WAV (made once). */
async function clip(): Promise<string> {
  const folder = join(tmpdir(), 'fnloom-dictation-live');
  mkdirSync(folder, { recursive: true });
  const file = join(folder, 'speech24k.wav');
  if (existsSync(file)) { return file; }
  const response = await fetch('https://api.openai.com/v1/audio/speech', {
    method: 'POST', headers: { authorization: `Bearer ${key ?? ''}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'gpt-4o-mini-tts', voice: 'alloy', input: TEXT, response_format: 'pcm' }),
  });
  if (!response.ok) { throw new Error(`The speech clip could not be made: ${String(response.status)}`); }
  const pcm = new Uint8Array(await response.arrayBuffer());
  const padded = new Uint8Array(pcm.length + 2 * 48_000);
  padded.set(pcm, 48_000);
  writeFileSync(file, pcm16Wav(padded, 24_000));
  return file;
}

const wav = await clip();
const data = mkdtempSync(join(tmpdir(), 'fnloom-dictation-data-'));
const cwd = mkdtempSync(join(tmpdir(), 'fnloom-dictation-cwd-'));
const lines: string[] = [];
const stack = await startStack({
  port: PORT, data, admin: ADMIN, build: false, watch: false, only: new Set(['hub']), systems: { fs: fsConfig(cwd) }, hubCwd: cwd,
  hubEnv: { OPENAI_API_KEY: key, FNLOOM_DICTATION_MODEL: MODEL, FNLOOM_LOG_FILES: 'false', FNLOOM_HTTPS: 'false' },
  output: (component, line) => { lines.push(`${component} ${line}`); },
});
const browser = await puppeteer.launch({
  headless: true,
  args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', `--use-file-for-fake-audio-capture=${wav}%noloop`, '--autoplay-policy=no-user-gesture-required'],
});
let failed: boolean;
try {
  const session = await stack.admin.hub.call('createSession', { title: 'Dictation live check' });
  const page = await browser.newPage();
  const errors: string[] = [];
  page.on('pageerror', (error) => { errors.push(error instanceof Error ? error.message : String(error)); });
  await page.goto(`${stack.url}/sign-in`, { waitUntil: 'networkidle0' });
  await page.waitForSelector('[data-testid="sign-in-form"]');
  await page.type('input[type="email"]', ADMIN.email);
  await page.type('input[type="password"]', ADMIN.password);
  await page.click('button[type="submit"]');
  await page.waitForFunction(() => location.pathname !== '/sign-in', { timeout: 20_000 });
  await page.goto(`${stack.url}/chat/${session.id}`, { waitUntil: 'networkidle0' });
  await page.waitForSelector('[data-testid="mic"]', { timeout: 20_000 });

  const clicked = Date.now();
  await page.click('[data-testid="mic"]');
  await page.waitForSelector('[data-testid="recording"]', { timeout: 10_000 });
  // a model that streams only once the recording ends (`text`) shows nothing while the clip plays
  const heardText = () => page.evaluate(() => (document.querySelector('[data-testid="heard"]')?.textContent ?? '').trim());
  const heard = await page.waitForFunction(() => (document.querySelector('[data-testid="heard"]')?.textContent ?? '').trim() !== '', { timeout: 9_000, polling: 20 }).then(() => true, () => false);
  const firstPartial = heard ? Date.now() - clicked : undefined;
  const partial = await heardText();
  // the clip is about 8.3 s long: stop once it has played
  await new Promise((resolve) => { setTimeout(resolve, Math.max(0, 9_000 - (Date.now() - clicked))); });
  const beforeStop = await heardText();
  const stopped = Date.now();
  await page.click('[data-testid="recording"] button[aria-label="Stop and transcribe"]');
  await page.waitForFunction(() => (document.querySelector('textarea')?.value ?? '').trim() !== '', { timeout: 30_000, polling: 20 });
  const final = await page.$eval('textarea', (element) => element.value.trim());
  const finalMs = Date.now() - stopped;
  const calls = await stack.admin.hub.call('modelCalls', { limit: 10 });
  const call = calls.items.find((item) => item.purpose === 'dictation');
  const words = (text: string) => text.toLowerCase().replace(/[^a-z ]/g, '').split(/\s+/).filter(Boolean);
  const expected = new Set(words(TEXT));
  const right = new Set(words(final).filter((word) => expected.has(word))).size / expected.size;
  console.log(JSON.stringify({
    model: MODEL, firstPartialFromClickMs: firstPartial, firstPartialFromSpeechMs: firstPartial === undefined ? undefined : firstPartial - 1_000, firstPartial: partial,
    partialBeforeStop: beforeStop, finalAfterStopMs: finalMs, final, wordsRight: Math.round(right * 100) / 100,
    call: call === undefined ? undefined : { modality: call.modality, model: call.model, status: call.status, cost: call.cost, units: call.units },
    pageErrors: errors,
  }, null, 2));
  // a live model must show text before stop; every model must get the words right and record its call
  const live = MODEL === 'gpt-live-transcribe' || MODEL === 'gpt-realtime-whisper';
  failed = (live && beforeStop === '') || right < 0.8 || call?.status !== 'done';
} catch (error) {
  failed = true;
  console.error(error);
  console.error(lines.slice(-40).join('\n'));
} finally {
  await browser.close();
  await stack.stop();
  rmSync(data, { recursive: true, force: true });
  rmSync(cwd, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
