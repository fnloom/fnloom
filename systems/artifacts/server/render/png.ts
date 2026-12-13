/**
 * SVG → PNG with resvg (`@resvg/resvg-js`, a native addon built per platform: the system is hub-run, so it may load
 * one), with Inter loaded and system fonts off.
 */
import { Resvg } from '@resvg/resvg-js';
import { SANS, sansFontFiles } from './fonts.ts';

/** A PNG and its size. */
export interface Png {
  readonly bytes: Uint8Array;
  readonly width: number;
  readonly height: number;
}

/**
 * Draw an SVG as a PNG `width` pixels wide (its own width when absent), on white unless `background` says otherwise, on
 * this thread (resvg holds it while it draws): the render worker's job; everything else calls `svgToPng` (offload.ts).
 */
export function svgToPngHere(svg: string, options: { width?: number | undefined; background?: string | undefined } = {}): Png {
  const resvg = new Resvg(svg, {
    font: { fontFiles: sansFontFiles(), loadSystemFonts: false, defaultFontFamily: SANS, sansSerifFamily: SANS },
    background: options.background ?? '#ffffff',
    ...(options.width === undefined ? {} : { fitTo: { mode: 'width' as const, value: Math.round(options.width) } }),
  });
  const rendered = resvg.render();
  return { bytes: new Uint8Array(rendered.asPng()), width: rendered.width, height: rendered.height };
}
