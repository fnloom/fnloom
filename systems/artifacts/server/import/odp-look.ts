/**
 * What an OpenDocument presentation says beside its text: where each slide's words stand, which of our charts its
 * charts are, and the logo its master pages draw. It has no theme, so its colours and fonts are taken from its slides.
 */
import type { Document } from 'domhandler';
import type { Unzipped } from 'fflate';
import type { LogoCorner } from '../../shared/deck-look.ts';
import type { AdapterFacts } from './adapter.ts';
import { readOdfChart, type ChartPart } from './charts.ts';
import { readXml, type Budget } from './limits.ts';
import { find, kids, walk } from './ooxml.ts';
import { odpDrawing, odpSlideFacts, type Drawn } from './pptx-slides.ts';

/** The largest part of a slide a picture on every slide may cover and still be a logo. */
const LOGO_AREA = 0.15;

/** A length (`1.5in`, `2cm`) in points. */
export function odfPoints(text: string | undefined): number | undefined {
  const match = /^(-?[\d.]+)(in|cm|mm|pt|pc|px)$/.exec(text ?? '');
  const each: Readonly<Record<string, number>> = { in: 72, cm: 28.3465, mm: 2.83465, pt: 1, pc: 12, px: 0.75 };
  const value = Number(match?.[1]) * (each[match?.[2] ?? ''] ?? Number.NaN);
  return Number.isFinite(value) ? value : undefined;
}

/** The charts of an OpenDocument file by the object each is kept as (`Object 1`). */
export function odfCharts(parts: Unzipped, budget: Budget): Map<string, ChartPart> {
  const charts = new Map<string, ChartPart>();
  for (const path of Object.keys(parts)) {
    const name = /^([^/]+)\/content\.xml$/.exec(path)?.[1];
    const doc = name === undefined ? undefined : readXml(parts, path, budget);
    if (name !== undefined && find(doc, 'chart:chart') !== undefined) { charts.set(name, readOdfChart(doc)); }
  }
  return charts;
}

/** What the master page most slides have is painted with, when it is not one colour. */
function masterFill(used: readonly string[], styles: Document | undefined): 'gradient' | 'picture' | 'pattern' | undefined {
  const counts = new Map<string, number>();
  for (const name of used) { counts.set(name, (counts.get(name) ?? 0) + 1); }
  const most = [...counts].sort((a, b) => b[1] - a[1])[0]?.[0];
  const master = kids(find(styles, 'office:master-styles'), 'style:master-page').find((one) => one.attribs['style:name'] === most);
  const style = kids(find(styles, 'office:automatic-styles'), 'style:style').find((one) => one.attribs['style:name'] === master?.attribs['draw:style-name']);
  switch (kids(style, 'style:drawing-page-properties')[0]?.attribs['draw:fill']) {
    case 'gradient': return 'gradient';
    case 'bitmap': return 'picture';
    case 'hatch': return 'pattern';
    case undefined: default: return undefined;
  }
}

/** Read what an OpenDocument presentation says about itself. */
export function readOdpFacts(parts: Unzipped, budget: Budget): { facts: AdapterFacts; drawn: readonly Drawn[]; logo?: { path: string; corner: LogoCorner }; flattened?: 'gradient' | 'picture' | 'pattern' } {
  const content = readXml(parts, 'content.xml', budget);
  const styles = readXml(parts, 'styles.xml', budget);
  const pages = kids(find(content, 'office:presentation'), 'draw:page');
  const slides = pages.map(odpSlideFacts);
  const page = find(styles, 'style:page-layout-properties');
  const [width = 960, height = 540] = [odfPoints(page?.attribs['fo:page-width']), odfPoints(page?.attribs['fo:page-height'])];
  let logo: { path: string; corner: LogoCorner } | undefined;
  for (const frame of walk(find(styles, 'office:master-styles'))) {
    const path = frame.name === 'draw:frame' ? kids(frame, 'draw:image')[0]?.attribs['xlink:href']?.replace(/^\.\//, '') : undefined;
    const [x, y, w, h] = ['svg:x', 'svg:y', 'svg:width', 'svg:height'].map((name) => odfPoints(frame.attribs[name]));
    if (path === undefined || /^[a-z]+:/i.test(path) || x === undefined || y === undefined || w === undefined || h === undefined || (w * h) / (width * height) > LOGO_AREA) { continue; }
    logo = { path, corner: `${y + h / 2 > height / 2 ? 'bottom' : 'top'}-${x + w / 2 > width / 2 ? 'right' : 'left'}` };
    break;
  }
  const flattened = masterFill(pages.map((one) => one.attribs['draw:master-page-name'] ?? ''), styles);
  return { facts: { slides, charts: odfCharts(parts, budget) }, drawn: pages.map(odpDrawing), ...(logo === undefined ? {} : { logo }), ...(flattened === undefined ? {} : { flattened }) };
}
