/**
 * The artifacts config: the settings a run uses (the config's over the machine's), the machine's as the page names
 * them, and each renderer tried on a sample, a failing one said without stopping the rest.
 */
import { describe, expect, it } from 'vitest';
import { checkRenderers, effectiveSettings, machineDefaults } from './config-checks.ts';
import { artifactsEnv } from './env.ts';

const machine = artifactsEnv.parse();

describe('the artifacts config', () => {
  it('lays the config over the machine’s settings', () => {
    const used = effectiveSettings(machine, { useBrowser: false, renderWidth: 800 });
    expect(used.ARTIFACTS_USE_BROWSER).toBe(false);
    expect(used.ARTIFACTS_RENDER_WIDTH).toBe(800);
    expect(used.ARTIFACTS_READ_LINES).toBe(machine.ARTIFACTS_READ_LINES);
    expect(machineDefaults(machine)).toMatchObject({ useBrowser: true, renderWidth: 1024, maxSource: 1_000_000 });
  });

  it('tries each renderer, and says one that fails', async () => {
    const found = await checkRenderers({ mermaid: { check: () => Promise.resolve({ ok: false, message: 'Mermaid didn’t load' }) } });
    expect(found.diagrams).toEqual({ ok: false, problem: 'Mermaid didn’t load' });
    expect(found.pdf.ok).toBe(true);
    expect(found.pictures.ok).toBe(true);
    expect(found.fonts).toBeUndefined();
    const fonts = { advice: () => Promise.resolve('Install fonts-noto-cjk.') };
    expect(await checkRenderers({ mermaid: { check: () => Promise.resolve({ ok: true, type: 'flowchart' }) }, fonts })).toMatchObject({ fonts: 'Install fonts-noto-cjk.' });
  }, 60_000);
});
