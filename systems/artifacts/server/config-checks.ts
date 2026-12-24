/**
 * The config page's checks (the contract's `configComponent.actions`) and the config over the machine's settings: the
 * settings an empty field keeps (`artifactsEnv`), each renderer tried on a tiny sample (Mermaid's diagram checker, the
 * PDF typesetter, the picture renderer) with how long it took, and the settings a run uses: the config's, else the
 * machine's. The browser the web system lends is not tried here: a config action can't call another system.
 */
import type { ArtifactDefaultsValue, ArtifactsConfigValue, RenderersCheckValue } from '../shared/index.ts';
import type { ArtifactsSettings } from './env.ts';
import type { MermaidCheck } from './mermaid/check.ts';
import { compileTypst, svgToPng } from './render/offload.ts';

/** The settings a run uses: the config's, over the machine's. */
export function effectiveSettings(machine: ArtifactsSettings, config: ArtifactsConfigValue | undefined): ArtifactsSettings {
  return {
    ...machine,
    ARTIFACTS_USE_BROWSER: config?.useBrowser ?? machine.ARTIFACTS_USE_BROWSER,
    ARTIFACTS_BROWSER_TIMEOUT: config?.browserTimeout ?? machine.ARTIFACTS_BROWSER_TIMEOUT,
    ARTIFACTS_RENDER_WIDTH: config?.renderWidth ?? machine.ARTIFACTS_RENDER_WIDTH,
    ARTIFACTS_READ_LINES: config?.readLines ?? machine.ARTIFACTS_READ_LINES,
    ARTIFACTS_MAX_SOURCE: config?.maxSource ?? machine.ARTIFACTS_MAX_SOURCE,
    ARTIFACTS_CHECK_PROBLEMS: config?.checkProblems ?? machine.ARTIFACTS_CHECK_PROBLEMS,
    ARTIFACTS_ASK_OVER: config?.askOver ?? machine.ARTIFACTS_ASK_OVER,
  };
}

/** The machine's settings as the config names them: what an empty field keeps. */
export function machineDefaults(machine: ArtifactsSettings): ArtifactDefaultsValue {
  return {
    useBrowser: machine.ARTIFACTS_USE_BROWSER, browserTimeout: machine.ARTIFACTS_BROWSER_TIMEOUT, renderWidth: machine.ARTIFACTS_RENDER_WIDTH,
    readLines: machine.ARTIFACTS_READ_LINES, maxSource: machine.ARTIFACTS_MAX_SOURCE, checkProblems: machine.ARTIFACTS_CHECK_PROBLEMS, askOver: machine.ARTIFACTS_ASK_OVER,
  };
}

/** One renderer tried: how long it took, or why it failed. */
async function timed(work: () => Promise<unknown>, now: () => number): Promise<{ ok: boolean; ms?: number; problem?: string }> {
  const started = now();
  try {
    await work();
    return { ok: true, ms: Math.round(now() - started) };
  } catch (error) {
    return { ok: false, problem: error instanceof Error ? error.message : String(error) };
  }
}

/** What the renderers check tries. */
export interface Renderers {
  readonly mermaid: { check(source: string): Promise<MermaidCheck> };
  /** What fonts to install for letters that can't be drawn here, in words. */
  readonly fonts?: { advice(): Promise<string | undefined> };
}

/** Try each renderer on a tiny sample; never throws. */
export async function checkRenderers(renderers: Renderers, now: () => number = () => performance.now()): Promise<RenderersCheckValue> {
  const diagrams = await timed(async () => {
    const found = await renderers.mermaid.check('flowchart LR\n  A[Start] --> B[Done]');
    if (!found.ok) { throw new Error(found.message); }
  }, now);
  const pdf = await timed(() => (compileTypst('= A heading\n\nA line of text.')), now);
  const pictures = await timed(() => svgToPng('<svg xmlns="http://www.w3.org/2000/svg" width="40" height="20"><rect width="40" height="20" fill="#2563eb"/></svg>'), now);
  const fonts = pdf.ok ? await renderers.fonts?.advice().catch(() => undefined) : undefined;
  return { diagrams, pdf, pictures, ...(fonts === undefined ? {} : { fonts }) };
}
