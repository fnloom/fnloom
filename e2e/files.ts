/** Small real files the e2e suites upload: a one-page PDF with a text layer, and workbooks. */
import { pdfFile } from '@fnloom/sdk/server/documents/testing';

export { workbookFile as workbook } from '@fnloom/sdk/server/documents/testing';

/** A one-page PDF whose page shows `lines`, one per line, in Helvetica. */
export function minimalPdf(lines: readonly string[]): Uint8Array {
  return pdfFile([lines]);
}
