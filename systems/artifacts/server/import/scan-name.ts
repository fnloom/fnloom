/** What a scanned page's picture is called in a document (its alt text), so the page can be found again: the writer names it, `scans.ts` reads it. */
export const scanName = (page: number): string => `Scanned page ${String(page)}`;

/** The page a picture is a scan of, by its name; undefined when it is none. */
export function scannedPage(name: string): number | undefined {
  const page = /^Scanned page (\d{1,5})$/.exec(name)?.[1];
  return page === undefined ? undefined : Number(page);
}
