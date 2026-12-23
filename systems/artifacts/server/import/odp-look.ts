/**
 * What an OpenDocument presentation says beside its text: where each slide's words stand, which of our charts its
 * charts are, and the logo its master pages draw. It has no theme, so its colours and fonts are taken from its slides.
 */
import type { Unzipped } from 'fflate';
import type { LogoCorner } from '../../shared/deck-look.ts';
import type { AdapterFacts } from './adapter.ts';
import { readOdfChart, type ChartPart } from './charts.ts';
import { readXml, type Budget } from './limits.ts';
import { find, kids, walk } from './ooxml.ts';
import { odpSlideFacts } from './pptx-slides.ts';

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

/** Read what an OpenDocument presentation says about itself. */
export function readOdpFacts(parts: Unzipped, budget: Budget): { facts: AdapterFacts; logo?: { path: string; corner: LogoCorner } } {
  const content = readXml(parts, 'content.xml', budget);
  const styles = readXml(parts, 'styles.xml', budget);
  const slides = kids(find(content, 'office:presentation'), 'draw:page').map(odpSlideFacts);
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
  return { facts: { slides, charts: odfCharts(parts, budget) }, ...(logo === undefined ? {} : { logo }) };
}
