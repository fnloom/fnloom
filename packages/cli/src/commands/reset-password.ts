/**
 * `harness reset-password [--email <email>] [--data <dir>] [--password -]`: a lost password, set again from the hub's
 * data folder with no sign-in (whoever has the data folder can read everything in it anyway). The hub's owner unless
 * `--email` names someone else. The new password is made and printed, or read from stdin's first line with
 * `--password -`; every device the person was signed in on is signed out, and `admin.json` (the account `harness
 * start` keeps for the command line) follows. It works whether or not the hub is running: a running hub closes the
 * person's open live-event sockets at its next check of their sign-ins (within about 15 seconds).
 */
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { z } from 'zod';
import { command } from '../command.ts';
import { ADMIN_FILE, dataFolder } from '../local.ts';

/** What the hub's reset answered (`@fnloom/hub/reset-password`): a reset, or why there was none. */
const ResetAnswer = z.union([
  z.object({ refused: z.string() }),
  z.object({
    email: z.string(), name: z.string(), owner: z.boolean(), signedOut: z.number(), disabled: z.boolean(), made: z.boolean(),
    savedAdmin: z.boolean().optional(),
  }),
]);

/** A new password as `harness start` makes one: 20 characters, about 120 bits. */
export function madePassword(): string {
  return randomBytes(15).toString('base64url');
}

export const resetPasswordCommand = command({
  path: ['reset-password'],
  summary: 'Set a new password for the hub’s owner (or --email someone) when it is lost, from its data folder; their devices are signed out.',
  usage: '[--email <email>] [--data <dir>] [--password -]',
  args: z.object({
    positionals: z.tuple([]),
    values: z.object({
      email: z.email().optional(),
      data: z.string().min(1).optional(),
      password: z.literal('-', 'give the new password on stdin: --password -').optional(),
    }),
  }),
  async run({ values }, io) {
    const data = dataFolder(io.cwd, values.data ?? io.settings.FNLOOM_DATA, io.env);
    let password = madePassword();
    const typed = values.password === '-';
    if (typed) {
      password = '';
      for await (const line of io.stdin()) {
        if (line.trim() !== '') { password = line.trim(); break; }
      }
      if (password === '') { io.out.warn('--password - reads the new password from stdin, but stdin was empty.'); return 1; }
    }
    const outcome = await io.resetPassword({ data, password, ...(values.email === undefined ? {} : { email: values.email }) });
    const answer = ResetAnswer.safeParse(outcome.result);
    if (!answer.success) { io.out.warn(`The hub’s answer didn’t read: ${JSON.stringify(outcome.result)}`); return 1; }
    if ('refused' in answer.data) { io.out.warn(answer.data.refused); return 1; }
    const reset = answer.data;
    io.out.line(`${reset.made ? 'Made a password' : 'Set a new password'} for ${reset.name} (${reset.email})${reset.owner ? ', the hub’s owner' : ''}.`);
    if (!typed) io.out.line(`  Password:  ${password}`);
    io.out.line(`  Signed out: ${reset.signedOut === 0 ? 'no devices were signed in' : `${String(reset.signedOut)} ${reset.signedOut === 1 ? 'device' : 'devices'}`}`);
    if (reset.savedAdmin === true) io.out.line(`  Saved in ${join(data, ADMIN_FILE)}, so the hub commands keep signing in.`);
    if (reset.disabled) io.out.warn('This account is turned off: the password works once an admin turns it back on.');
    return outcome.exit;
  },
});
