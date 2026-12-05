/**
 * `harness worker`: run a worker here (`scripts/worker.ts`), for the hub on this machine (`--local`) or a hub on
 * another machine (`--hub <url>`, joining the first time with `--join <token>`), until Ctrl+C.
 */
import { z } from 'zod';
import { command, UsageError } from '../command.ts';

export const workerCommand = command({
  path: ['worker'],
  summary: 'Run a worker here that does a hub\'s heavy work: --local for the hub on this machine, or --hub <url> --join <token> for one elsewhere.',
  usage: '(--local [--data <dir>] [--port <n>] | --hub <url> [--join <token>] [--pool <name>] [--labels <a,b>] [--home <dir>] [--ca <file>] [--health-port <n>]) [--slots <n>] [--id <name>]',
  args: z.object({
    positionals: z.tuple([]),
    values: z.object({
      local: z.boolean().optional(),
      hub: z.string().url('a hub address such as https://hub.example:4300').optional(),
      join: z.string().min(1).optional(),
      pool: z.string().regex(/^[a-z0-9][a-z0-9.-]{0,63}$/, 'a pool name such as cpu or gpu').optional(),
      labels: z.string().regex(/^[^,\s]+(,[^,\s]+)*$/, 'a comma list such as gpu,fast').optional(),
      slots: z.string().regex(/^\d+$/, 'a number').optional(),
      data: z.string().min(1).optional(),
      port: z.string().regex(/^\d+$/, 'a port number').optional(),
      home: z.string().min(1).optional(),
      ca: z.string().min(1).optional(),
      'health-port': z.string().regex(/^\d+$/, 'a port number').optional(),
      id: z.string().regex(/^[A-Za-z0-9._-]{1,64}$/, 'letters, digits, dots, dashes and underscores').optional(),
    }),
  }),
  run: ({ values }, io) => {
    if (values.local === true && values.hub !== undefined) throw new UsageError('--local and --hub: choose one');
    if (values.local !== true && values.hub === undefined) throw new UsageError('say where the hub is: --local, or --hub <url>');
    const { 'health-port': healthPort, ...rest } = values;
    return io.worker({ cwd: io.cwd, out: io.out, ...rest, ...(healthPort === undefined ? {} : { healthPort }) });
  },
});
