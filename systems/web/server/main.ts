/**
 * The web system's entry. The hub (or `npm run dev`) starts it to serve the system (`serve.ts`); the system starts it
 * again for each packed file it reads (Word, Excel, PDF, zip), which is read in that process alone.
 */
import { fileRole } from '@fnloom/sdk/server/file-process';

const settings = fileRole();
if (settings === undefined) {
  await import('./serve.ts');
} else {
  const { createDocumentRegistry, serveDocumentJob } = await import('@fnloom/sdk/server/documents');
  serveDocumentJob(settings, createDocumentRegistry());
}
