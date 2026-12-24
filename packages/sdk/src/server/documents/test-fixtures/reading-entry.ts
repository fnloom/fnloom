/** The entry tests read documents apart with: what a system's own entry does when it is started for one. */
import { fileRole } from '../../file-process/index.ts';
import { createDocumentRegistry, serveDocumentJob } from '../index.ts';

const settings = fileRole();
if (settings !== undefined) { serveDocumentJob(settings, createDocumentRegistry()); }
