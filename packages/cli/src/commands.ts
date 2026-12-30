/**
 * Every command, loaded (`COMMANDS`), for the CLI as a library (`@fnloom/cli`) and its tests. The `harness` binary
 * doesn't import this: it loads only the command it runs (`COMMAND_LIST` in `cli.ts`).
 */
import type { CliCommand } from './command.ts';
import { availableCommand } from './commands/available.ts';
import { buildCommand } from './commands/build.ts';
import { exportDataCommand } from './commands/data.ts';
import { installCommand } from './commands/install.ts';
import { listCommand, startCommand, stopCommand, uninstallCommand, upgradeCommand } from './commands/manage.ts';
import { storeAnswerCommand, storeCommand, storeMoveCommand } from './commands/store.ts';
import { mcpCommand } from './commands/mcp.ts';
import { newCommand } from './commands/new.ts';
import { packCommand } from './commands/pack.ts';
import { publishCommand } from './commands/publish.ts';
import { resetPasswordCommand } from './commands/reset-password.ts';
import { systemRunCommand } from './commands/run.ts';
import { startHarnessCommand } from './commands/start.ts';
import { testCommand } from './commands/test.ts';
import { workerCommand } from './commands/worker.ts';
import { systemCheckCommand, updateCommand } from './commands/update.ts';
import { updatesMirrorCommand } from './commands/updates-mirror.ts';
import { backupCommand, restoreCommand } from './commands/backup.ts';

/** Every command, in the order help lists them. */
export const COMMANDS = [
  startHarnessCommand, workerCommand, availableCommand, newCommand, buildCommand, testCommand, packCommand, publishCommand, installCommand, systemRunCommand, exportDataCommand, listCommand, startCommand, stopCommand, upgradeCommand, uninstallCommand,
  storeCommand, storeMoveCommand, storeAnswerCommand, mcpCommand, updateCommand, systemCheckCommand, updatesMirrorCommand, resetPasswordCommand, backupCommand, restoreCommand,
] as const satisfies readonly CliCommand[];
