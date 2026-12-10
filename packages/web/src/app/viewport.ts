/**
 * The height the app has on screen, kept in the CSS variable `--app-height` on the root element: the browser's visual
 * viewport, which shrinks when a phone's keyboard opens. The viewport meta tag asks for the same thing
 * (`interactive-widget=resizes-content`), but browsers that ignore it (Safari, older WebViews, an installed app) still
 * shrink the visual viewport, so the shell sizes itself to this and the message box and the row under it sit right
 * above the keyboard. Without a visual viewport nothing is set and `100dvh` stands.
 */

/** What tracking reads of the visual viewport. */
export interface VisibleArea {
  readonly height: number;
  addEventListener(type: 'resize', listener: () => void): void;
  removeEventListener(type: 'resize', listener: () => void): void;
}

/** What tracking needs of the window. */
export interface ViewportWindow {
  readonly visualViewport?: VisibleArea | null | undefined;
  readonly document: { readonly documentElement: { readonly style: Pick<CSSStyleDeclaration, 'setProperty' | 'removeProperty'> } };
}

/** The variable the shell's height reads. */
export const APP_HEIGHT = '--app-height';

/** Keep `--app-height` at the visual viewport's height; returns what stops it. */
export function trackVisualViewport(win: ViewportWindow): () => void {
  const viewport = win.visualViewport;
  const style = win.document.documentElement.style;
  if (viewport === undefined || viewport === null) { return () => undefined; }
  const set = (): void => { style.setProperty(APP_HEIGHT, `${String(Math.round(viewport.height))}px`); };
  set();
  viewport.addEventListener('resize', set);
  return () => {
    viewport.removeEventListener('resize', set);
    style.removeProperty(APP_HEIGHT);
  };
}
