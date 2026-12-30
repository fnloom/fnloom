/**
 * `@fnloom/cli`: the `harness` command line as a library: every command (`COMMANDS`), `runCli`, the io seams it runs
 * over, and the hub client scripts use (`./hub-client`).
 */
export { COMMAND_LIST, findCommand, helpText, runCli, usageOf, type CommandEntry } from './cli.ts';
export { COMMANDS } from './commands.ts';
export { HUB_OPTIONS, UsageError, command, optionsOf, parseCommand, type CliCommand, type CliIo, type CliOutput, type HubOptions } from './command.ts';
export { NodeFiles, type CliFiles, type FileStat } from './files.ts';
export { cliEnv, cliSettings, connectHub, hubTarget, secretOption, withSavedAdmin, ENV_FILE_URL_REFUSED, type CliEnv, type CliSettings, type HubSession, type SecretFlag, type HubTarget } from './hub.ts';
export { nodeIo } from './io.ts';
export { goLiveIfInstalled, goLiveWhenPaired, liveApi, type GoLiveOutcome, type LiveApi } from './live.ts';
export { ADMIN_FILE, AdminFile, BUNDLED_SYSTEMS_DIR, CLI_NAME, FNLOOM_ROOT, PREMADE_DIR, START_SCRIPT, dataFolder, dataFolderNote, defaultDataFolder, isStartScript, isWorkerScript, readAdminFile, sameLocalHub, WORKER_SCRIPT, type StartOptions, type StartScript, type WorkerOptions, type WorkerScript } from './local.ts';
export { bundledSystem, bundledSystems, type BundledSystem } from './commands/available.ts';
export { PREMADE, componentOf, packagedSystems, startComponents, startedWhen, systemOfComponent, type Premade } from './premade.ts';
