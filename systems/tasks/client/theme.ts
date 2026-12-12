/**
 * The theme shown, as the app's own `useDarkTheme` and `usePalette` read it, for the graph's colours and the gantt's
 * palette: dark or light (`data-theme`, else the device's preference), and the chart colours resolved to hex
 * (ECharts reads hex and rgb, not `oklch()`), read again when the theme changes.
 */
import type { VisualPalette } from '@fnloom/sdk';
import { onBeforeUnmount, onMounted, ref, shallowRef, type Ref } from 'vue';

/** Whether the page shows its dark theme now. */
export function isDark(doc: Document = document): boolean {
  const theme = doc.documentElement.dataset['theme'];
  if (theme === 'dark' || theme === 'light') { return theme === 'dark'; }
  return doc.defaultView?.matchMedia('(prefers-color-scheme: dark)').matches === true;
}

/** Call `update` now and whenever the theme or the device's preference changes. */
function onTheme(update: () => void): void {
  let observer: MutationObserver | undefined;
  let media: MediaQueryList | undefined;
  onMounted(() => {
    update();
    observer = new MutationObserver(update);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    media = window.matchMedia('(prefers-color-scheme: dark)');
    media.addEventListener('change', update);
  });
  onBeforeUnmount(() => { observer?.disconnect(); media?.removeEventListener('change', update); });
}

/** Whether the page shows its dark theme, kept up to date. */
export function useDark(): Readonly<Ref<boolean>> {
  const dark = ref(typeof document === 'undefined' ? false : isDark());
  onTheme(() => { dark.value = isDark(); });
  return dark;
}

/** The light palette, for a page with no tokens. */
export const LIGHT_PALETTE: VisualPalette = {
  series: ['#4b5fd0', '#d06a2c', '#1d8a62', '#c2408e', '#2283a8', '#9a8414', '#7a46b5', '#c8414a'],
  text: '#1d1f24', muted: '#5b5f69', grid: '#e2e3e7', surface: '#ffffff', up: '#25875a', down: '#c8414a', font: 'system-ui, sans-serif', dark: false,
};

/** One OKLCH colour as sRGB hex (the CSS Color 4 conversion, clamped into gamut). */
export function oklchToHex(lightness: number, chroma: number, hue: number): string {
  const rad = (hue * Math.PI) / 180;
  const a = chroma * Math.cos(rad); const b = chroma * Math.sin(rad);
  const l = (lightness + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (lightness - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (lightness - 0.0894841775 * a - 1.291485548 * b) ** 3;
  const linear = [4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s, -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s, -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s];
  const channel = (x: number): string => {
    const c = Math.min(1, Math.max(0, x));
    return Math.round((c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055) * 255).toString(16).padStart(2, '0');
  };
  return `#${linear.map(channel).join('')}`;
}

const OKLCH = /^oklch\(\s*([\d.]+)(%?)\s+([\d.]+)\s+([\d.]+)/i;

/** A computed CSS colour as a chart reads it. */
export function chartColor(css: string): string {
  const value = css.trim();
  const match = OKLCH.exec(value);
  if (match === null) { return value; }
  const [, l = '0', lPercent, c = '0', h = '0'] = match;
  return oklchToHex(Number(l) / (lPercent === '%' ? 100 : 1), Number(c), Number(h));
}

/** The palette of the theme shown, each token resolved through a hidden probe. */
export function readPalette(doc: Document = document): VisualPalette {
  const view = doc.defaultView;
  if (view === null) { return LIGHT_PALETTE; }
  const probe = doc.createElement('span');
  probe.style.display = 'none';
  doc.body.append(probe);
  const read = (token: string, fallback: string): string => {
    probe.style.color = '';
    probe.style.color = `var(${token})`;
    const value = chartColor(view.getComputedStyle(probe).color);
    return value === '' || value.includes('var(') ? fallback : value;
  };
  try {
    return {
      series: LIGHT_PALETTE.series.map((fallback, i) => read(`--chart-${String(i + 1)}`, fallback)),
      text: read('--text', LIGHT_PALETTE.text), muted: read('--text-dim', LIGHT_PALETTE.muted), grid: read('--border', LIGHT_PALETTE.grid),
      surface: read('--surface', LIGHT_PALETTE.surface), up: read('--ok', LIGHT_PALETTE.up), down: read('--danger', LIGHT_PALETTE.down),
      font: view.getComputedStyle(doc.body).fontFamily || LIGHT_PALETTE.font, dark: isDark(doc),
    };
  } finally {
    probe.remove();
  }
}

/** The palette of the theme shown, read again when it changes. */
export function usePalette(): Readonly<Ref<VisualPalette>> {
  const palette = shallowRef<VisualPalette>(LIGHT_PALETTE);
  onTheme(() => { palette.value = readPalette(); });
  return palette;
}
