/** A system that is ended while a file is being read: it starts the reading of one that never ends and tells its process. */
import { spawn } from 'node:child_process';
import { ImportProcess } from '../process.ts';

const files = new ImportProcess({
  entry: new URL('./breaking-entry.ts', import.meta.url),
  start: (program, args, options) => {
    const child = spawn(program, args, options);
    console.log(String(child.pid));
    return child;
  },
});
void files.run({ job: 'read', name: 'hang.rtf', bytes: new Uint8Array(), options: {} });
