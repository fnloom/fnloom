/**
 * The `harness` command line: every command (`COMMAND_LIST`, each loaded when it runs), help, and `runCli`, which finds the command an argv names,
 * parses its arguments with its schema, runs it over the given io and turns what it throws into a message and an exit
 * code (1 for a failed command, 2 for bad usage).
 */
import { ApiError } from '@ayepi/core';
import { ADMIN_TOKEN, UsageError, parseCommand, type CliCommand, type CliIo } from './command.ts';
import { CLI_NAME } from './local.ts';

/**
 * A command as help lists it, and how to load it: a command's module (and what it imports: Vite, the hub's update and
 * installer code, the MCP bridge) is loaded only when that command runs, so `fnloom start`, `fnloom mcp` and `--help`
 * don't pay for the others. Its words, usage and summary are the command's own (`cli.test.ts` checks they match).
 */
export interface CommandEntry extends Pick<CliCommand, 'path' | 'usage' | 'summary'> {
  load(): Promise<CliCommand>;
}

/** Every command, in the order help lists them (`COMMANDS` in `commands.ts` holds them loaded). */
export const COMMAND_LIST: readonly CommandEntry[] = [
  { path: ['start'], usage: '[--port <n>] [--data <dir>] [--root <dir>] [--systems <list>]',
    summary: 'Start the hub and the default systems here (data in ~/.fnloom), printing where to open it and how to sign in.',
    load: async () => (await import('./commands/start.ts')).startHarnessCommand },
  { path: ['worker'], usage: '(--local [--data <dir>] [--port <n>] | --hub <url> [--join <token>] [--pool <name>] [--labels <a,b>] [--home <dir>] [--ca <file>] [--health-port <n>]) [--slots <n>] [--id <name>]',
    summary: 'Run a worker here that does a hub\'s heavy work: --local for the hub on this machine, or --hub <url> --join <token> for one elsewhere.',
    load: async () => (await import('./commands/worker.ts')).workerCommand },
  { path: ['system', 'available'], usage: '',
    summary: 'List the premade systems this copy of fnloom carries, which ones start runs, and how to install the others.',
    load: async () => (await import('./commands/available.ts')).availableCommand },
  { path: ['system', 'new'], usage: '<name> [--dir <parent folder>] [--from <template folder>] [--instances one|many]',
    summary: 'Make a system folder from the template, with its name filled in.',
    load: async () => (await import('./commands/new.ts')).newCommand },
  { path: ['system', 'build'], usage: '[dir] [--skip-typecheck] [--hub <url>] [--token <token>]',
    summary: 'Typecheck a system, check its name and context, and bundle its server and client into dist/.',
    load: async () => (await import('./commands/build.ts')).buildCommand },
  { path: ['test'], usage: '[dir] [--previews] [--json] [--filter <text>]',
    summary: 'Run a system\'s own tests (the SDK test kit); --previews also shoots its components into a gallery.',
    load: async () => (await import('./commands/test.ts')).testCommand },
  { path: ['system', 'pack'], usage: '[dir] [--out <file>] [--skip-typecheck]',
    summary: 'Build if needed, then zip dist/ with every file hashed into a package the hub installs.',
    load: async () => (await import('./commands/pack.ts')).packCommand },
  { path: ['system', 'publish'], usage: '[dir] [--dry-run] [--skip-typecheck] (the publisher token in FNLOOM_MARKETPLACE_TOKEN)',
    summary: 'Pack a system and publish it to the public marketplace (--dry-run: only check it).',
    load: async () => (await import('./commands/publish.ts')).publishCommand },
  { path: ['system', 'install'], usage: '<zip | folder | premade-name | npm-spec> [--config <file.json>] [--instance <name>] [--data <export.zip>] [--no-start] [--wait <ms>] [--store system|hub|external [--store-engine postgres|sqlserver --store-url-env <VAR> | --store-url <url> --store-schema <schema>]]',
    summary: 'Install a package zip, a folder, a premade system by name or an npm package on a hub, which pairs, configures and starts it.',
    load: async () => (await import('./commands/install.ts')).installCommand },
  { path: ['system', 'run'], usage: '<name | folder | zip> --hub <url> [--instance <name>] [--token <pairing token> | --token -] [--data <dir>]',
    summary: 'Run a system on this machine, connected to a hub elsewhere: a premade name, a folder or a package zip. Stays in the foreground.',
    load: async () => (await import('./commands/run.ts')).systemRunCommand },
  { path: ['system', 'export-data'], usage: '<system> [--instance <name>] [--out <file>] [--with-secrets --yes]',
    summary: 'Download an installed instance’s data folder as a zip (its config too, with --with-secrets --yes).',
    load: async () => (await import('./commands/data.ts')).exportDataCommand },
  { path: ['system', 'list'], usage: '',
    summary: 'List the hub’s systems and their instances.',
    load: async () => (await import('./commands/manage.ts')).listCommand },
  { path: ['system', 'start'], usage: '<system> [--instance <name>]',
    summary: 'Start an installed system (every instance, or one with --instance).',
    load: async () => (await import('./commands/manage.ts')).startCommand },
  { path: ['system', 'stop'], usage: '<system> [--instance <name>]',
    summary: 'Stop an installed system (every instance, or one with --instance).',
    load: async () => (await import('./commands/manage.ts')).stopCommand },
  { path: ['system', 'upgrade'], usage: '<system> [--version <version>]',
    summary: 'Upgrade an installed system from its npm or git source (a zip upgrades by installing a newer zip).',
    load: async () => (await import('./commands/manage.ts')).upgradeCommand },
  { path: ['system', 'uninstall'], usage: '<system> [--instance <name>] [--delete-store]',
    summary: 'Stop and remove an installed system’s instances (one with --instance); their data folders stay, and so does each one’s own store unless --delete-store.',
    load: async () => (await import('./commands/manage.ts')).uninstallCommand },
  { path: ['system', 'store'], usage: '<system> [--instance <name>]',
    summary: 'Show a system’s own store: where it lives, its state, size and tables, its migrations, its backups and its move.',
    load: async () => (await import('./commands/store.ts')).storeCommand },
  { path: ['system', 'store', 'move'], usage: '<system> --to hub|system|external [--engine postgres|sqlserver --url <url|-> --schema <name>] [--instance <name>] [--cancel-runs | --keep-waiting]',
    summary: 'Move a system’s store to the hub, the system, or an external database, and follow the move until it ends.',
    load: async () => (await import('./commands/store.ts')).storeMoveCommand },
  { path: ['system', 'store', 'answer'], usage: '<system> cancel|wait [--instance <name>]',
    summary: 'Answer a store move waiting on runs still going: cancel them, or keep waiting until they finish.',
    load: async () => (await import('./commands/store.ts')).storeAnswerCommand },
  { path: ['mcp'], usage: '<slug> [--hub <url>] (the secret in FNLOOM_MCP_SECRET)',
    summary: 'Bridge a hub MCP to stdin and stdout, for MCP clients that speak stdio only.',
    load: async () => (await import('./commands/mcp.ts')).mcpCommand },
  { path: ['update'], usage: '[status|check|install|rollback|restore] [--dry-run] [--allow-data]',
    summary: 'See, check for, install or roll back fnloom updates on a hub.',
    load: async () => (await import('./commands/update.ts')).updateCommand },
  { path: ['system', 'check'], usage: '--against <version> [folder] [--json] [--strict]',
    summary: 'Check a system folder against a fnloom release with that release’s own checker (no hub needed).',
    load: async () => (await import('./commands/update.ts')).systemCheckCommand },
  { path: ['updates', 'mirror'], usage: '--to <folder> [--channel stable|beta] [--platforms linux-x64,win32-x64] [--since <version>] [--from <url>]',
    summary: 'Copy fnloom’s update files (checked against the release keys) into a folder hubs can update from.',
    load: async () => (await import('./commands/updates-mirror.ts')).updatesMirrorCommand },
  { path: ['reset-password'], usage: '[--email <email>] [--data <dir>] [--password -]',
    summary: 'Set a new password for the hub’s owner (or --email someone) when it is lost, from its data folder; their devices are signed out.',
    load: async () => (await import('./commands/reset-password.ts')).resetPasswordCommand },
  { path: ['backup'], usage: '[--to <dir>] [--passphrase -] [--data <dir>]',
    summary: 'Back up the whole hub (database, keys, files, systems and their stores) while it runs, or a stopped hub’s folder with --data.',
    load: async () => (await import('./commands/backup.ts')).backupCommand },
  { path: ['restore'], usage: '<backup folder> [--data <dir>] [--passphrase -] [--force]',
    summary: 'Put a backup back onto a stopped hub (what is there now is moved aside, not deleted).',
    load: async () => (await import('./commands/backup.ts')).restoreCommand },
];

/** A command's call as people type it: `harness system build [dir] [--skip-typecheck]`. */
export function usageOf(definition: Pick<CliCommand, 'path' | 'usage'>): string {
  return [CLI_NAME, ...definition.path, definition.usage].filter((part) => part !== '').join(' ');
}

/** The help text: every command with its summary. */
export function helpText(): string {
  const width = Math.max(...COMMAND_LIST.map((c) => usageOf(c).length));
  return [
    `${CLI_NAME}: run fnloom here (${CLI_NAME} start), and make, build, test, pack and install its systems.`,
    '',
    ...COMMAND_LIST.map((c) => `  ${usageOf(c).padEnd(width)}  ${c.summary}`),
    '',
    'Commands that talk to a hub take --hub <url> (or FNLOOM_URL) and sign in with FNLOOM_TOKEN, or --token - to read the token',
    'from stdin, or the admin account in .env. A token typed as --token <token> can be seen by other programs on this machine.',
  ].join('\n');
}

/** The command an argv names (the longest path that matches), and the rest of the argv. */
export function findCommand(argv: readonly string[]): { command: CommandEntry; rest: readonly string[] } | undefined {
  const matches = COMMAND_LIST.filter((c) => c.path.every((word, i) => argv[i] === word)).sort((a, b) => b.path.length - a.path.length);
  const found = matches[0];
  return found === undefined ? undefined : { command: found, rest: argv.slice(found.path.length) };
}

/** Run the CLI over an argv; resolves with the exit code. */
export async function runCli(argv: readonly string[], io: CliIo): Promise<number> {
  if (argv.length === 0 || argv[0] === 'help' || argv.includes('--help')) {
    io.out.line(helpText());
    return 0;
  }
  const found = findCommand(argv);
  if (found === undefined) {
    io.out.warn(`unknown command: ${argv.join(' ')}`);
    io.out.warn(helpText());
    return 2;
  }
  try {
    // each command's own parse gives `run` the arguments its schema describes
    return await runParsed(await found.command.load(), found.rest, io);
  } catch (error) {
    if (error instanceof UsageError) {
      io.out.warn(`${error.message}\nusage: ${usageOf(found.command)}`);
      return 2;
    }
    io.out.warn(error instanceof ApiError ? `the hub refused: ${error.message} (${error.code})` : error instanceof Error ? error.message : String(error));
    return 1;
  }
}

/** Parse and run one command; a `--token` it takes is read from stdin when given as `-` (the admin token, unless the command names its own). */
async function runParsed<C extends CliCommand>(definition: C, argv: readonly string[], io: CliIo): Promise<number> {
  const parsed = parseCommand(definition, argv);
  const given = parsed.values['token'];
  const token = typeof given === 'string' ? await (await import('./hub.ts')).secretOption(given, io, definition.token ?? ADMIN_TOKEN) : given;
  return definition.run(token === given ? parsed : { ...parsed, values: { ...parsed.values, token } }, io);
}
