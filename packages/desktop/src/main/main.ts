/**
 * The desktop app's main process: one window that shows a hub's app (the same app as in a browser or on a phone),
 * the start page (`launcher/`) for choosing which hub, a tray icon, and the local hub's lifecycle.
 *
 * - **Which hub:** this computer's (`LocalHub`, started by the app) or one elsewhere (an address the person entered;
 *   several are remembered). The choice made last opens at the next start; "Switch hub" goes back to the start page.
 * - **Tray:** open, start or stop this computer's hub, switch hub, keep it running in the background, launch at login,
 *   updates, quit. Closing the window keeps the app (and the hub) running there; Quit stops the hub the app started
 *   and exits.
 * - **Notifications:** the hub's app hands new notifications to the bridge (`preload.ts`); they show on the desktop
 *   while the window isn't in front, and clicking one opens what it leads to.
 * - **Links:** `fnloom://open/<path>` and `fnloom://connect?url=<hub>` (`deep-link.ts`); one copy of the app runs at a
 *   time, and a second start hands its link to the first.
 * - **Updates:** from GitHub releases, only for signed installed builds (`updates.ts`).
 * - **In the background:** with "Keep my hub running in the background" on, a per-user service runs this computer's
 *   hub (`background.ts`): the app never starts its own, it waits for that one and opens it; Start, Stop and Restart
 *   control the service; quitting leaves it running. Turning it off removes the service and the app runs the hub
 *   again. It is asked once (the Windows installer's page, else the start page), and can be changed on the start page
 *   and in the tray.
 *
 * For tests and development, the environment can point everything elsewhere: `FNLOOM_DESKTOP_PROFILE` (the app's own
 * settings folder), `FNLOOM_DATA` (the hub's data), `FNLOOM_DESKTOP_ROOT` (the folder the fs system serves),
 * `FNLOOM_DESKTOP_DOCUMENTS` (the folder standing in for Documents, where the usual fs folder goes),
 * `FNLOOM_DESKTOP_START=local|ask|<hub address>` (which hub opens), `FNLOOM_DESKTOP_NETWORK=off` (the hub listens on
 * this computer only), `FNLOOM_DESKTOP_UPDATES=off`.
 */
import { execFile, spawn, spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, nativeTheme, net, Notification, session, shell, Tray,
  type IpcMainEvent, type IpcMainInvokeEvent, type MenuItemConstructorOptions, type WebContents,
} from 'electron';
import { BackgroundService, findOnPath, serviceLayout, type BackgroundDeps } from './background.ts';
import { deepLinkInArgs, parseDeepLink, PROTOCOL, type DeepLink } from './deep-link.ts';
import { hubLabel, hubOrigin, onHub } from './hub-url.ts';
import { allowFirewall, firewallState, keepFirewallRule, type FirewallState, type RunCommand } from './firewall.ts';
import { takeInstallerChoices, type InstallerChoices } from './installer-choices.ts';
import { LocalHub, type LocalHubState, type Runtime } from './local-hub.ts';
import { HIDDEN_ARG, setLinuxAutostart } from './login-item.ts';
import { rememberRoot, shouldAskRoot } from './first-run.ts';
import { pickPort, portMovedNotice } from './ports.ts';
import type { ServiceConfig } from './service-config.ts';
import { chooseDataFolder, dataFolder, dataFolderNote, resolveRuntime, rootFolder } from './runtime.ts';
import { SettingsStore, type StartWith } from './settings.ts';
import { localSignIn } from './sign-in.ts';
import { BuildInfo, UpdateChecker, updatePolicy, type UpdatePolicy } from './updates.ts';
import { autoUpdater } from 'electron-updater';

const env = process.env;
if (env['FNLOOM_DESKTOP_PROFILE'] !== undefined && env['FNLOOM_DESKTOP_PROFILE'] !== '') { app.setPath('userData', env['FNLOOM_DESKTOP_PROFILE']); }
if (env['FNLOOM_DESKTOP_DOCUMENTS'] !== undefined && env['FNLOOM_DESKTOP_DOCUMENTS'] !== '') { app.setPath('documents', env['FNLOOM_DESKTOP_DOCUMENTS']); }
app.setAppUserModelId('com.fnloom.desktop');

/** The repository root, in development (this file is `packages/desktop/dist/main.js`). */
const REPOSITORY = join(__dirname, '..', '..', '..');
const LAUNCHER = join(__dirname, 'launcher', 'index.html');
const ASSETS = join(__dirname, 'assets');

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  run();
}

function run(): void {
  const settings = new SettingsStore(join(app.getPath('userData'), 'settings.json'));
  const build = readBuildInfo();
  const policy = updatePolicy({ packaged: app.isPackaged, build, platform: process.platform, env });
  const logFile = join(app.getPath('userData'), 'logs', 'local-hub.log');
  // an earlier ~/.harness beside ~/.fnloom: said once, at start
  const dataNote = dataFolderNote(chooseDataFolder(settings.value.local.data, env));
  if (dataNote !== undefined) { writeLog(logFile, `${new Date().toISOString()} app ${dataNote}`); }
  const runtime = resolveRuntime({ packaged: app.isPackaged, resources: process.resourcesPath, repository: REPOSITORY, platform: process.platform, env, data: dataFolder(settings.value.local.data, env) });
  const hubData = (): string => dataFolder(settings.value.local.data, env);
  const hubRoot = (): string => rootFolder(settings.value.local.root, env, app.getPath('documents'));
  const hubNetwork = (): boolean => (env['FNLOOM_DESKTOP_NETWORK'] ?? '').toLowerCase() !== 'off' && settings.value.local.network;
  // FNLOOM_DESKTOP_PORT: the port tried first while none is kept (the smoke test's own, away from a real app's)
  const firstPort = Number.parseInt(env['FNLOOM_DESKTOP_PORT'] ?? '', 10);
  const lastPort = (): number | undefined => settings.value.local.port ?? (Number.isInteger(firstPort) ? firstPort : undefined);
  const keepPort = (port: number): void => {
    if (settings.value.local.port === port) { return; }
    // another program (or a second hub) holds the port phones were given: say so, they need the new address
    const before = settings.value.local.port;
    if (before !== undefined) {
      notice = portMovedNotice(before, port);
      writeLog(logFile, `${new Date().toISOString()} app port ${String(before)} was taken; the hub moved to ${String(port)}`);
    }
    try { settings.update((s) => ({ ...s, local: { ...s.local, port } })); } catch (error) { writeLog(logFile, `could not save the port: ${String(error)}`); }
  };

  const background = makeBackground(runtime);

  // ---- Windows Firewall: whether phones on this network can reach the hub (`firewall.ts`) ----
  const runCommand: RunCommand = (command, args) => new Promise((done) => {
    execFile(command, [...args], { windowsHide: true, timeout: 120_000 }, (error, stdout, stderr) => {
      done({ code: error === null ? 0 : typeof error.code === 'number' ? error.code : 1, output: `${stdout}${stderr}` });
    });
  });
  /** What the firewall does to phones; undefined off Windows, with the network choice off, or before the first check. */
  let firewall: FirewallState | undefined;
  /** Read it again (at start, when the network choice changes, and after the rule is added); the start page follows. */
  function checkFirewall(): void {
    if (process.platform !== 'win32' || !hubNetwork()) { firewall = undefined; pushState(); return; }
    // for the port the hub is on (or will take); a rule for a port it left doesn't let phones in
    const port = 'port' in local.state ? local.state.port : settings.value.local.port;
    void firewallState(runtime.node, process.platform, runCommand, port).then((state) => { firewall = state; pushState(); });
  }
  /** Keeping the rule (`keepFirewallRule`); one at a time. */
  let firewallKeeping = false;
  /**
   * The hub runs on `port`: add the rule the installer was asked for, or move the app's rule to the hub's new port
   * (it moves when its port is taken). Nothing to do (no prompt) when neither applies. Answers whether it went on
   * (it reads the state itself then).
   */
  function keepFirewall(port: number): boolean {
    const choice = settings.value.local.firewall ?? {};
    if (firewallKeeping) { return true; }
    if (process.platform !== 'win32' || !hubNetwork() || (choice.wanted !== true && (choice.port === undefined || choice.port === port))) { return false; }
    firewallKeeping = true;
    void keepFirewallRule(choice, { program: runtime.node, port, platform: process.platform, network: hubNetwork(), run: runCommand })
      .then((kept) => {
        try { settings.update((s) => ({ ...s, local: { ...s.local, firewall: kept.choice } })); } catch (error) { writeLog(logFile, `could not save the firewall choice: ${String(error)}`); }
        if (kept.state !== undefined) {
          firewall = kept.state;
          writeLog(logFile, `${new Date().toISOString()} app firewall rule for port ${String(port)}: ${kept.state}`);
          pushState();
        }
      })
      .finally(() => { firewallKeeping = false; });
    return true;
  }
  /** What the background service is doing for the app right now (shown as starting or stopping). */
  let backgroundBusy: 'turning-on' | 'turning-off' | 'stopping' | undefined;
  /** Why turning it on or starting it didn't work. */
  let backgroundProblem: string | undefined;
  /** Bringing the service up to date at start; a start of the hub waits for it. */
  let backgroundSync: Promise<void> = Promise.resolve();
  /** Turning the service on or off; a start of the hub waits for it (it decides which hub starts). */
  let backgroundChange: Promise<void> = Promise.resolve();
  const backgroundOn = (): boolean => background !== undefined && settings.value.background === true;

  const local = new LocalHub({
    runtime,
    data: hubData,
    root: hubRoot,
    network: hubNetwork,
    lastPort,
    keepPort,
    background: () => (backgroundOn() && settings.value.local.port !== undefined ? { port: settings.value.local.port } : undefined),
    spawn: (command, args, options) => spawn(command, [...args], options),
    answers: async (url) => {
      try { return (await net.fetch(`${url}/readyz`, { bypassCustomProtocolHandlers: true })).ok; } catch { return false; }
    },
    killTree: killTree,
    makeFolder: (path) => { mkdirSync(path, { recursive: true }); },
    log: (line, stream) => { writeLog(logFile, `${new Date().toISOString()} ${stream} ${line}`); },
  });

  // ---- the background service ----

  /** The service for this computer, or undefined where there is none. */
  function makeBackground(hubRuntime: Runtime): BackgroundService | undefined {
    const systemd = process.platform === 'linux'
      && spawnSync('systemctl', ['--user', 'show-environment'], { stdio: 'ignore', timeout: 5_000 }).status === 0;
    const layout = serviceLayout({
      platform: process.platform,
      profile: app.getPath('userData'),
      profileOverride: env['FNLOOM_DESKTOP_PROFILE'],
      // the service starts with no PATH of the app's: Node.js by its full path, also in development
      node: findOnPath(hubRuntime.node, env, process.platform, existsSync),
      appImage: app.isPackaged ? env['APPIMAGE'] : undefined,
      home: homedir(),
      env,
      uid: typeof process.getuid === 'function' ? process.getuid() : undefined,
      username: userInfo().username,
      systemd,
    });
    if (layout === undefined) { return undefined; }
    const deps: BackgroundDeps = {
      run: (command, args) => new Promise((done) => {
        execFile(command, [...args], { windowsHide: true, timeout: 60_000 }, (error, stdout, stderr) => {
          const code = error === null ? 0 : typeof error.code === 'number' ? error.code : 1;
          done({ code, output: `${stdout}${stderr}${error !== null && typeof error.code !== 'number' ? error.message : ''}` });
        });
      }),
      readFile: (path) => { try { return readFileSync(path); } catch { return undefined; } },
      age: (path) => { try { return Date.now() - statSync(path).mtimeMs; } catch { return undefined; } },
      writeFile: (path, data) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, data); },
      removeFile: (path) => { rmSync(path, { force: true }); },
      alive: (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } },
      killTree,
      spawnDetached: (command, args, extra) => {
        spawn(command, [...args], { detached: true, stdio: 'ignore', windowsHide: true, env: { ...process.env, ...extra } }).unref();
      },
      sleep: (ms) => new Promise((done) => { setTimeout(done, ms); }),
    };
    return new BackgroundService(layout, deps);
  }

  /** The service's config: the same port, folders and network choice the app's own hub uses. */
  function serviceConfig(service: BackgroundService, port: number): ServiceConfig {
    return {
      version: app.getVersion(),
      runtime: app.isPackaged && process.platform === 'linux' && (env['APPIMAGE'] ?? '') !== '' ? 'beside-executable' : { ...runtime, node: service.layout.program[0] ?? runtime.node },
      port,
      data: hubData(),
      root: hubRoot(),
      network: hubNetwork(),
      log: logFile,
      stopFile: service.paths.stopFile,
      pidFile: service.paths.pidFile,
    };
  }

  /** The service's program and config, to write. */
  function serviceContent(service: BackgroundService, port: number): { runner: Buffer; config: ServiceConfig } {
    return { runner: readFileSync(join(__dirname, 'service-runner.js')), config: serviceConfig(service, port) };
  }

  /** The port for the background hub: the one kept, else a free one (kept from now on). */
  async function backgroundPort(): Promise<number> {
    const kept = settings.value.local.port;
    if (kept !== undefined) { return kept; }
    const port = await pickPort(lastPort());
    keepPort(port);
    return port;
  }

  function changedBackground(): void {
    pushState();
    rebuildTray();
  }

  /** Turn the background service on: the app's own hub stops, the service starts, and the app opens it once up. */
  async function turnBackgroundOn(): Promise<void> {
    if (background === undefined || backgroundBusy !== undefined) { return; }
    backgroundBusy = 'turning-on';
    backgroundProblem = undefined;
    changedBackground();
    const showedLocal = current !== undefined && current === lastLocalUrl;
    const change = (async () => {
      try {
        await local.stop();
        // the app's own hub is gone, so its port is free again (or the kept one is taken by something else)
        const port = await pickPort(lastPort());
        keepPort(port);
        await background.enable(serviceContent(background, port));
        settings.update((s) => ({ ...s, background: true }));
      } catch (error) {
        backgroundProblem = `Couldn't keep the hub running in the background: ${error instanceof Error ? error.message : String(error)}`;
        writeLog(logFile, `${new Date().toISOString()} background ${backgroundProblem}`);
        await background.disable().catch(() => undefined);
        settings.update((s) => ({ ...s, background: false }));
      } finally {
        backgroundBusy = undefined;
        changedBackground();
      }
    })();
    backgroundChange = change;
    await change;
    if (showedLocal) { openWhenUp = true; }
    if (showedLocal || backgroundOn()) { void startLocal(); }
  }

  /** Turn the background service off: it stops and is removed, and the app runs the hub again if it was running. */
  async function turnBackgroundOff(): Promise<void> {
    if (background === undefined || backgroundBusy !== undefined) { return; }
    const wasRunning = local.state.status === 'running' || local.state.status === 'starting';
    const showedLocal = current !== undefined && current === lastLocalUrl;
    backgroundBusy = 'turning-off';
    changedBackground();
    let removed = false;
    const change = (async () => {
      try {
        await local.stop();
        await background.disable();
        backgroundProblem = undefined;
        removed = true;
        settings.update((s) => ({ ...s, background: false }));
      } catch (error) {
        // still registered: it stays on (and runs again), and the start page says why
        backgroundProblem = `Couldn't remove the background service: ${error instanceof Error ? error.message : String(error)}`;
        writeLog(logFile, `${new Date().toISOString()} background ${backgroundProblem}`);
      } finally {
        backgroundBusy = undefined;
        changedBackground();
      }
    })();
    backgroundChange = change;
    await change;
    if (!removed) {
      if (wasRunning) { void startLocal(); }
      return;
    }
    if (wasRunning) {
      if (showedLocal) { openWhenUp = true; }
      void local.start();
    }
  }

  function setBackground(on: boolean): void {
    // turning it on starts the hub: the first time, ask where the fs system works first
    if (on && background !== undefined && settings.value.background !== true && askRootFirst('background')) { return; }
    // the first answer "no": nothing to remove
    if (!on && settings.value.background === undefined) { settings.update((s) => ({ ...s, background: false })); return; }
    void (on ? turnBackgroundOn() : turnBackgroundOff());
  }

  /** Start this computer's hub: the background service's (then wait for it), or the app's own. */
  async function startLocal(): Promise<void> {
    // the first start asks where the fs system works (for the background service's hub too)
    if (askRootFirst('start')) { return; }
    // turning it on or off decides which hub this is: wait for that first
    await backgroundChange;
    if (background !== undefined && backgroundOn()) {
      await backgroundSync;
      try {
        await backgroundPort();
        await background.start();
      } catch (error) {
        backgroundProblem = `Couldn't start the background service: ${error instanceof Error ? error.message : String(error)}`;
        writeLog(logFile, `${new Date().toISOString()} background ${backgroundProblem}`);
        changedBackground();
      }
    }
    await local.start();
  }

  /** Stop this computer's hub: the background service's (until it is started again, or the next sign-in), or the app's own. */
  async function stopLocal(): Promise<void> {
    if (background === undefined || !backgroundOn()) { await local.stop(); return; }
    if (backgroundBusy !== undefined) { return; }
    backgroundBusy = 'stopping';
    changedBackground();
    try {
      await local.stop();
      await background.stop();
    } finally {
      backgroundBusy = undefined;
      changedBackground();
    }
  }

  async function restartLocal(): Promise<void> {
    await stopLocal();
    await startLocal();
  }

  /** At start: bring the service up to date (an update moved or changed it), and apply the installer's choice. */
  function startBackground(installed: InstallerChoices): void {
    if (background === undefined) { return; }
    const choice = installed.background;
    if (choice !== undefined && choice !== settings.value.background) {
      setBackground(choice);
      return;
    }
    if (!backgroundOn()) { return; }
    backgroundSync = (async () => {
      try {
        const result = await background.sync(serviceContent(background, await backgroundPort()));
        if (result !== 'unchanged') { writeLog(logFile, `${new Date().toISOString()} background service ${result}`); }
      } catch (error) {
        backgroundProblem = `Couldn't start the background service: ${error instanceof Error ? error.message : String(error)}`;
        writeLog(logFile, `${new Date().toISOString()} background ${backgroundProblem}`);
        changedBackground();
      }
    })();
    void startLocal();
  }

  /**
   * Install a downloaded update. The background hub keeps running: on Windows the installer stops it while it
   * replaces the files and starts it again (`build/installer.nsh`), so a failed install never leaves it stopped;
   * elsewhere the files are replaced under it. Either way the app's next start restarts it on the new version
   * (`sync`: its config names the version).
   */
  function installUpdate(): void {
    quitting = true;
    updates?.install();
  }

  let window: BrowserWindow | undefined;
  let tray: Tray | undefined;
  /** The hub the window shows (its origin), or undefined on the start page. */
  let current: string | undefined;
  /** Open the local hub once it is up (asked for while it was starting). */
  let openWhenUp = false;
  /** Something to say on the start page (a hub that couldn't be reached). */
  let notice: string | undefined;
  let quitting = false;
  let updates: UpdateChecker | undefined;
  /** The first start's question (where the fs system works), while it is asked: the folder shown, and what follows. */
  let rootQuestion: { folder: string; then: 'open' | 'start' | 'background' } | undefined;
  /** A `fnloom://` link that arrived before the window was ready. */
  let pendingLink: string | undefined = deepLinkInArgs(process.argv);

  const startWith = (): StartWith => {
    const forced = env['FNLOOM_DESKTOP_START'];
    if (forced === 'local' || forced === 'ask') { return forced; }
    if (forced !== undefined && forced !== '') { const url = hubOrigin(forced); if (url !== undefined) { return { hub: url }; } }
    return settings.value.startWith;
  };

  // ---- the window ----

  function createWindow(show: boolean): BrowserWindow {
    const created = new BrowserWindow({
      width: 1280, height: 860, minWidth: 380, minHeight: 500, show: false, title: 'fnloom',
      backgroundColor: nativeTheme.shouldUseDarkColors ? '#0c0d10' : '#f9fafb',
      icon: join(ASSETS, 'icon.png'),
      autoHideMenuBar: process.platform !== 'darwin',
      webPreferences: { preload: join(__dirname, 'preload.js'), contextIsolation: true, sandbox: true, nodeIntegration: false, spellcheck: true },
    });
    if (show) { created.once('ready-to-show', () => { created.show(); }); }
    created.on('close', (event) => {
      if (quitting) { return; }
      // not kept in the tray: closing the window quits (on a Mac the app stays in the Dock, as Mac apps do)
      if (!settings.value.closeToTray) {
        if (process.platform !== 'darwin') { setImmediate(() => { app.quit(); }); }
        return;
      }
      event.preventDefault();
      created.hide();
      if (!settings.value.trayNoticeShown && Notification.isSupported()) {
        settings.update((s) => ({ ...s, trayNoticeShown: true }));
        new Notification({ title: 'fnloom is still running', body: 'It keeps running in the tray. Choose Quit there to stop it.', silent: true }).show();
      }
    });
    created.on('closed', () => { window = undefined; });
    guardNavigation(created.webContents);
    created.webContents.on('did-fail-load', (_event, code, description, url, mainFrame) => {
      // -3 is a navigation the page itself cancelled (another one replaced it)
      if (!mainFrame || code === -3 || url.startsWith('file:')) { return; }
      notice = `Couldn't reach ${hubLabel(current ?? url)}: ${description}.`;
      showLauncher();
    });
    return created;
  }

  /** The window, made if there is none; a new one shows the hub it was on, else the start page, unless `load` is false. */
  function ensureWindow(load = true): BrowserWindow {
    if (window === undefined) {
      window = createWindow(true);
      if (load) {
        if (current === undefined) { void window.loadFile(LAUNCHER); } else { void window.loadURL(current); }
      }
    }
    return window;
  }

  function focus(): void {
    const win = ensureWindow();
    if (win.isMinimized()) { win.restore(); }
    win.show();
    win.focus();
  }

  function showLauncher(): void {
    current = undefined;
    const win = ensureWindow(false);
    void win.loadFile(LAUNCHER);
    rebuildTray();
  }

  function openHub(origin: string, path = '/'): void {
    current = origin;
    notice = undefined;
    const win = ensureWindow(false);
    void win.loadURL(`${origin}${path}`);
    rebuildTray();
  }

  /**
   * Before the hub's first start, ask on the start page where the fs system works (`first-run.ts`); true when asking,
   * and the start waits for the answer.
   */
  function askRootFirst(then: 'open' | 'start' | 'background'): boolean {
    if (!shouldAskRoot(settings.value.local, env)) { return false; }
    rootQuestion = { folder: rootQuestion?.folder ?? rootFolder(settings.value.local.root, env, app.getPath('documents')), then };
    focus();
    if (current !== undefined || window?.webContents.getURL().startsWith('file:') !== true) { showLauncher(); } else { pushState(); }
    return true;
  }

  /** Open this computer's hub, starting it first if it isn't running. */
  function openLocal(path = '/'): void {
    const state = local.state;
    if (state.status === 'running') { openHub(state.url, path); return; }
    if (askRootFirst('open')) { return; }
    openWhenUp = true;
    if (current !== undefined || window?.webContents.getURL().startsWith('file:') !== true) { showLauncher(); }
    void startLocal();
  }

  /** Links inside the window: the hub's own pages stay; other sites open in the browser. */
  function guardNavigation(contents: WebContents): void {
    const allowed = (url: string): boolean => (url.startsWith('file:') ? url.split('#')[0]?.split('?')[0] === fileUrl(LAUNCHER) : current !== undefined && onHub(url, current));
    contents.on('will-navigate', (event, url) => {
      if (allowed(url)) { return; }
      event.preventDefault();
      openOutside(url);
    });
    // a server's redirect off the hub goes to the browser too
    contents.on('will-redirect', (event, url, _inPlace, mainFrame) => {
      if (!mainFrame || allowed(url)) { return; }
      event.preventDefault();
      openOutside(url);
    });
    // a window the hub opened (its own page) follows the same rules
    contents.on('did-create-window', (child) => { guardNavigation(child.webContents); });
    contents.setWindowOpenHandler(({ url }) => {
      if (current !== undefined && onHub(url, current)) {
        return { action: 'allow', overrideBrowserWindowOptions: { icon: join(ASSETS, 'icon.png'), webPreferences: { preload: join(__dirname, 'preload.js'), contextIsolation: true, sandbox: true } } };
      }
      openOutside(url);
      return { action: 'deny' };
    });
  }

  function openOutside(url: string): void {
    if (/^(https?|mailto):/i.test(url)) { void shell.openExternal(url); }
  }

  // ---- the local hub ----

  /** The address of the local hub while it ran, to tell when the window shows it. */
  let lastLocalUrl: string | undefined;

  local.onState((state) => {
    if (state.status === 'running' && openWhenUp) {
      openWhenUp = false;
      openHub(state.url);
    }
    if (state.status === 'failed') { openWhenUp = false; }
    // the hub the window showed stopped: back to the start page, which says so
    if ((state.status === 'stopped' || state.status === 'failed') && current !== undefined && current.startsWith('http://127.0.0.1:') && current === lastLocalUrl) { showLauncher(); }
    // the hub's port may have moved: read the firewall for it, then keep the app's rule on it
    if (state.status === 'running') { lastLocalUrl = state.url; if (!keepFirewall(state.port)) { checkFirewall(); } }
    pushState();
    rebuildTray();
  });

  // ---- what the pages may ask ----

  ipcMain.on('desktop:version', (event: IpcMainEvent) => { event.returnValue = app.getVersion(); });

  ipcMain.handle('hub:local-sign-in', async (event: IpcMainInvokeEvent) => {
    const state = local.state;
    if (state.status !== 'running' || !onHub(event.senderFrame?.url ?? '', state.url)) { return undefined; }
    const account = local.credentials();
    if (account === undefined) { return undefined; }
    return localSignIn(state.url, account, (url, init) => net.fetch(url, init));
  });

  ipcMain.on('hub:notify', (event: IpcMainEvent, notice: { id: number; title: string; body: string; tag?: string }) => {
    // only the hub's own pages, never a page of another site framed in one
    if (current === undefined || !onHub(event.senderFrame?.url ?? '', current)) { return; }
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!Notification.isSupported() || (win !== null && win.isVisible() && win.isFocused())) { return; }
    const shown = new Notification({ title: notice.title.slice(0, 200), body: notice.body.slice(0, 500), icon: join(ASSETS, 'icon.png') });
    shown.on('click', () => {
      focus();
      if (!event.sender.isDestroyed()) { event.sender.send('hub:notice-clicked', notice.id); }
    });
    shown.show();
  });

  const fromLauncher = (event: IpcMainInvokeEvent): boolean => (event.senderFrame?.url ?? '').split('#')[0]?.split('?')[0] === fileUrl(LAUNCHER);

  ipcMain.handle('launcher:state', (event) => (fromLauncher(event) ? launcherState() : undefined));
  ipcMain.handle('launcher:act', async (event, action: string, ...args: unknown[]) => {
    if (!fromLauncher(event)) { return undefined; }
    const text = (value: unknown): string => (typeof value === 'string' ? value : '');
    switch (action) {
      case 'open-local':
        settings.update((s) => ({ ...s, startWith: 'local' }));
        openLocal();
        break;
      case 'start-local': void startLocal(); break;
      case 'first-run-choose': {
        if (rootQuestion === undefined) { return undefined; }
        const picked = await dialog.showOpenDialog(ensureWindow(), {
          title: 'The folder fnloom works in', defaultPath: rootQuestion.folder, properties: ['openDirectory', 'createDirectory'],
        });
        const path = picked.filePaths[0];
        if (!picked.canceled && path !== undefined && rootQuestion !== undefined) { rootQuestion = { ...rootQuestion, folder: path }; }
        break;
      }
      case 'first-run-use': {
        if (rootQuestion === undefined) { return undefined; }
        const { folder, then } = rootQuestion;
        rootQuestion = undefined;
        settings.update((s) => rememberRoot(s, folder));
        if (then === 'open') { openLocal(); } else if (then === 'background') { setBackground(true); } else { void startLocal(); }
        break;
      }
      case 'first-run-cancel': rootQuestion = undefined; pushState(); break;
      case 'stop-local': await stopLocal(); break;
      case 'restart-local': void restartLocal(); break;
      case 'background': setBackground(args[0] === true); break;
      case 'connect': {
        const hub = settings.rememberHub(text(args[0]), text(args[1]));
        if (hub === undefined) { return { problem: 'That isn\'t a hub address. Try one like https://hub.example.com or 192.168.1.20:4300.' }; }
        settings.update((s) => ({ ...s, startWith: { hub: hub.url } }));
        openHub(hub.url);
        break;
      }
      case 'open-hub': {
        const hub = settings.hub(text(args[0]));
        if (hub === undefined) { return undefined; }
        settings.rememberHub(hub.url);
        settings.update((s) => ({ ...s, startWith: { hub: hub.url } }));
        openHub(hub.url);
        break;
      }
      case 'forget': settings.forgetHub(text(args[0])); break;
      case 'launch-at-login': setLaunchAtLogin(args[0] === true); break;
      case 'close-to-tray': settings.update((s) => ({ ...s, closeToTray: args[0] === true })); break;
      case 'network': settings.update((s) => ({ ...s, local: { ...s.local, network: args[0] === true } })); checkFirewall(); break;
      case 'allow-firewall': {
        if (process.platform !== 'win32') { return undefined; }
        // the hub's port (the front door's: http and https both); the one it will take when it isn't running yet
        const port = 'port' in local.state ? local.state.port : settings.value.local.port;
        if (port === undefined) { return { problem: 'Start the hub first, so its port is known.' }; }
        firewall = await allowFirewall(runtime.node, port, runCommand);
        // the app's rule: moved with the hub when its port moves
        if (firewall === 'open') { settings.update((s) => ({ ...s, local: { ...s.local, firewall: { port } } })); }
        if (firewall !== 'open') { pushState(); return { problem: 'Windows didn’t add the rule. Allow it when Windows asks for permission, or add it in Windows Defender Firewall › Allow an app.' }; }
        break;
      }
      case 'choose-folder': {
        const kind = args[0] === 'data' ? 'data' : 'root';
        const win = ensureWindow();
        const picked = await dialog.showOpenDialog(win, {
          title: kind === 'data' ? 'Where the hub keeps its data' : 'The folder fnloom works in',
          properties: ['openDirectory', 'createDirectory'],
        });
        const path = picked.filePaths[0];
        if (!picked.canceled && path !== undefined) { settings.update((s) => (kind === 'root' ? rememberRoot(s, path) : { ...s, local: { ...s.local, data: path } })); }
        break;
      }
      case 'reset-folder': {
        const kind = args[0] === 'data' ? 'data' : 'root';
        settings.update((s) => { const { [kind]: _dropped, ...rest } = s.local; return { ...s, local: rest }; });
        break;
      }
      case 'open-folder': {
        const state = launcherState();
        void shell.openPath(args[0] === 'data' ? state.local.data : state.local.root);
        break;
      }
      case 'show-log': if (existsSync(logFile)) { shell.showItemInFolder(logFile); } break;
      case 'check-updates': return { ran: await updates?.check() ?? false };
      case 'install-update': installUpdate(); break;
      default: return undefined;
    }
    pushState();
    return { ok: true };
  });

  function launcherState() {
    return {
      version: app.getVersion(),
      platform: process.platform,
      local: {
        state: backgroundBusy === 'turning-on' ? { status: 'starting' as const, port: settings.value.local.port ?? 0 }
          : backgroundBusy !== undefined ? { status: 'stopping' as const } : local.state,
        data: hubData(),
        root: hubRoot(),
        dataChosen: settings.value.local.data !== undefined,
        rootChosen: settings.value.local.root !== undefined,
        network: settings.value.local.network,
        firewall,
        // the background hub's lines are in the log it writes
        recent: local.state.status !== 'failed' ? [] : backgroundOn() ? logTail(logFile, 12) : local.recent.slice(-12),
      },
      background: {
        supported: background !== undefined,
        on: backgroundOn(),
        /** Not chosen yet: the start page asks. */
        ask: background !== undefined && settings.value.background === undefined,
        busy: backgroundBusy,
        problem: backgroundProblem,
      },
      hubs: settings.value.hubs.map(({ url, name, lastUsed }) => ({ url, name, lastUsed })),
      startWith: settings.value.startWith,
      launchAtLogin: settings.value.launchAtLogin,
      closeToTray: settings.value.closeToTray,
      updates: { ...updatesView(policy), ready: updates?.ready },
      notice,
      firstRun: rootQuestion === undefined ? undefined : { folder: rootQuestion.folder },
    };
  }

  function pushState(): void {
    if (window !== undefined && !window.isDestroyed() && current === undefined) { window.webContents.send('launcher:state', launcherState()); }
  }
  settings.onChange(() => {
    pushState();
    // a folder or the network choice changed: the background hub takes it the next time it starts
    const port = settings.value.local.port;
    if (background !== undefined && backgroundOn() && backgroundBusy === undefined && port !== undefined) {
      try { background.writeConfig(serviceConfig(background, port)); } catch (error) { writeLog(logFile, `could not save the background service's config: ${String(error)}`); }
    }
  });

  // ---- certificates: a hub with its own certificate authority ----

  app.on('certificate-error', (event, _contents, url, _error, certificate, callback) => {
    const origin = hubOrigin(url);
    const hub = origin === undefined ? undefined : settings.hub(origin);
    if (hub !== undefined && hub.trustedCertificate === certificate.fingerprint) {
      event.preventDefault();
      callback(true);
      return;
    }
    if (hub === undefined || origin !== current) { callback(false); return; }
    event.preventDefault();
    const choice = dialog.showMessageBoxSync(ensureWindow(), {
      type: 'warning',
      buttons: ['Trust this hub', 'Cancel'],
      defaultId: 1,
      cancelId: 1,
      title: 'Check this hub\'s certificate',
      message: `${hub.name} uses a certificate this computer doesn't know.`,
      detail: `A hub with its own certificate authority is normal. Trust it only if this is your hub.\n\nIssued by: ${certificate.issuerName}\nFingerprint: ${certificate.fingerprint}`,
    });
    if (choice === 0) { settings.trustCertificate(hub.url, certificate.fingerprint); }
    callback(choice === 0);
  });

  // ---- the tray ----

  function rebuildTray(): void {
    if (tray === undefined) { return; }
    const state = local.state;
    const status = localStatusText(state);
    const inBackground = backgroundOn();
    const busy = backgroundBusy !== undefined;
    const outside = state.status === 'running' && state.external && state.background !== true;
    const items: MenuItemConstructorOptions[] = [
      { label: 'Open fnloom', click: () => { focus(); } },
      { type: 'separator' },
      { label: `This computer's hub: ${busy ? (backgroundBusy === 'turning-on' ? 'starting…' : 'stopping…') : status}`, enabled: false },
      state.status === 'running' || state.status === 'starting'
        ? { label: outside ? 'Started outside the app' : 'Stop this computer\'s hub', enabled: !outside && !busy, click: () => { void stopLocal(); } }
        : { label: 'Start this computer\'s hub', enabled: state.status !== 'stopping' && !busy, click: () => { void startLocal(); } },
      ...(inBackground && state.status === 'running' ? [{ label: 'Restart this computer\'s hub', enabled: !busy, click: () => { void restartLocal(); } }] : []),
      { label: 'Switch hub…', click: () => { focus(); showLauncher(); } },
      { type: 'separator' },
      ...(background === undefined ? [] : [{ label: 'Keep hub running in the background', type: 'checkbox' as const, checked: inBackground, enabled: !busy, click: (item: Electron.MenuItem) => { setBackground(item.checked); } }]),
      { label: 'Launch at login', type: 'checkbox', checked: settings.value.launchAtLogin, click: (item) => { setLaunchAtLogin(item.checked); } },
      ...(updates?.ready !== undefined
        ? [{ label: `Restart to update to ${updates.ready}`, click: () => { installUpdate(); } }]
        : policy.enabled ? [{ label: 'Check for updates', click: () => { void updates?.check(); } }] : []),
      { type: 'separator' },
      { label: 'Quit fnloom', click: () => { app.quit(); } },
    ];
    tray.setContextMenu(Menu.buildFromTemplate(items));
    tray.setToolTip(`fnloom${current === undefined ? '' : ` · ${hubLabel(current)}`}`);
  }

  function createTray(): void {
    const image = nativeImage.createFromPath(join(ASSETS, process.platform === 'darwin' ? 'trayTemplate.png' : 'tray.png'));
    if (process.platform === 'darwin') { image.setTemplateImage(true); }
    tray = new Tray(image);
    tray.on('click', () => { if (process.platform !== 'darwin') { focus(); } });
    rebuildTray();
  }

  // ---- the app menu ----

  function setMenu(): void {
    const devTools = !app.isPackaged || env['FNLOOM_DESKTOP_DEVTOOLS'] === '1';
    const template: MenuItemConstructorOptions[] = [
      ...(process.platform === 'darwin' ? [{ role: 'appMenu' as const }] : []),
      {
        label: 'File',
        submenu: [
          { label: 'Switch hub…', accelerator: 'CmdOrCtrl+Shift+H', click: () => { focus(); showLauncher(); } },
          { type: 'separator' },
          process.platform === 'darwin' ? { role: 'close' } : { label: 'Close window', accelerator: 'CmdOrCtrl+W', click: () => { window?.close(); } },
          ...(process.platform === 'darwin' ? [] : [{ label: 'Quit fnloom', accelerator: 'CmdOrCtrl+Q', click: () => { app.quit(); } }]),
        ],
      },
      { role: 'editMenu' },
      {
        label: 'View',
        submenu: [
          { label: 'Back', accelerator: process.platform === 'darwin' ? 'Cmd+[' : 'Alt+Left', click: () => { window?.webContents.navigationHistory.goBack(); } },
          { label: 'Forward', accelerator: process.platform === 'darwin' ? 'Cmd+]' : 'Alt+Right', click: () => { window?.webContents.navigationHistory.goForward(); } },
          { role: 'reload' },
          { type: 'separator' },
          { role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' },
          { type: 'separator' },
          { role: 'togglefullscreen' },
          ...(devTools ? [{ role: 'toggleDevTools' as const }] : []),
        ],
      },
      { role: 'windowMenu' },
      {
        role: 'help',
        submenu: [
          { label: 'fnloom website', click: () => { void shell.openExternal('https://fnloom.com'); } },
          { label: 'Show the hub\'s log', click: () => { if (existsSync(logFile)) { shell.showItemInFolder(logFile); } } },
          { label: `Version ${app.getVersion()}`, enabled: false },
        ],
      },
    ];
    Menu.setApplicationMenu(Menu.buildFromTemplate(template));
  }

  // ---- launch at login ----

  function setLaunchAtLogin(on: boolean): void {
    settings.update((s) => ({ ...s, launchAtLogin: on }));
    if (!app.isPackaged) { return; }
    if (process.platform === 'linux') {
      setLinuxAutostart(env['XDG_CONFIG_HOME'] ?? join(homedir(), '.config'), env['APPIMAGE'] ?? process.execPath, on);
    } else {
      app.setLoginItemSettings({ openAtLogin: on, args: [HIDDEN_ARG] });
    }
    rebuildTray();
  }

  // ---- links ----

  function follow(link: DeepLink): void {
    if (link.kind === 'open') {
      if (current !== undefined) { openHub(current, link.path); } else if (startWith() === 'local' || local.state.status === 'running' || backgroundOn()) { openLocal(link.path); } else { focus(); }
      focus();
      return;
    }
    focus();
    const known = settings.hub(link.url);
    const choice = known !== undefined ? 0 : dialog.showMessageBoxSync(ensureWindow(), {
      type: 'question', buttons: ['Connect', 'Cancel'], defaultId: 0, cancelId: 1,
      title: 'Connect to a hub', message: `Connect to the hub at ${hubLabel(link.url)}?`, detail: link.url,
    });
    if (choice !== 0) { return; }
    const hub = settings.rememberHub(link.url);
    if (hub !== undefined) { openHub(hub.url); }
  }

  function handleLink(raw: string | undefined): void {
    if (raw === undefined) { return; }
    const link = parseDeepLink(raw);
    if (link !== undefined) { follow(link); }
  }

  app.on('second-instance', (_event, argv) => {
    const link = deepLinkInArgs(argv);
    if (link !== undefined) { handleLink(link); } else { focus(); }
  });
  app.on('open-url', (event, url) => {
    event.preventDefault();
    if (app.isReady()) { handleLink(url); } else { pendingLink = url; }
  });

  // ---- start and quit ----

  app.on('before-quit', (event) => {
    if (!local.active) { quitting = true; return; }
    event.preventDefault();
    quitting = true;
    void local.stop().finally(() => { app.quit(); });
  });
  // the tray keeps the app running with no window; Quit ends it
  app.on('window-all-closed', () => { if (quitting) { app.quit(); } });
  app.on('activate', () => { focus(); });

  void app.whenReady().then(() => {
    checkFirewall();
    // the hub's pages may notify, use the clipboard, go full screen and use the microphone (dictation); nothing else,
    // and no other site
    const permitted = new Set(['notifications', 'clipboard-read', 'clipboard-sanitized-write', 'fullscreen', 'media']);
    const fromHub = (url: string): boolean => current !== undefined && onHub(url, current);
    session.defaultSession.setPermissionRequestHandler((_contents, permission, callback, details) => {
      const audioOnly = permission !== 'media' || ('mediaTypes' in details && (details.mediaTypes ?? []).every((type) => type === 'audio'));
      callback(permitted.has(permission) && audioOnly && fromHub(details.requestingUrl));
    });
    session.defaultSession.setPermissionCheckHandler((_contents, permission, origin) => permitted.has(permission) && fromHub(origin));
    if (!app.isPackaged && process.platform === 'win32' && env['FNLOOM_DESKTOP_PROTOCOL'] === '1') {
      app.setAsDefaultProtocolClient(PROTOCOL, process.execPath, [join(__dirname, '..')]);
    }
    setMenu();
    createTray();
    const hidden = process.argv.includes(HIDDEN_ARG) || (process.platform === 'darwin' && app.getLoginItemSettings().wasOpenedAtLogin);
    const first = startWith();
    // the Windows installer's pages leave their answers here (`build/installer.nsh`), read once
    const installed = takeInstallerChoices(join(app.getPath('userData'), 'installer.json'));
    if (installed.firewall === true) {
      settings.update((s) => ({ ...s, local: { ...s.local, firewall: { ...s.local.firewall, wanted: true } } }));
    }
    startBackground(installed);
    if (first === 'local') {
      if (hidden) { void startLocal(); } else { openLocal(); }
    } else if (first === 'ask') {
      if (!hidden) { showLauncher(); }
    } else if (!hidden) {
      openHub(first.hub);
    }
    if (!hidden) { ensureWindow().once('ready-to-show', () => { window?.show(); }); }
    if (policy.enabled && build !== undefined) { startUpdates(build); }
    if (pendingLink !== undefined) { const link = pendingLink; pendingLink = undefined; handleLink(link); }
  });

  function startUpdates(info: BuildInfo): void {
    // electron-updater's updater is made only when updates are on (never in development or an unsigned build)
    const [owner = '', repo = ''] = info.releases.split('/');
    autoUpdater.setFeedURL({ provider: 'github', owner, repo });
    updates = new UpdateChecker({
      updater: autoUpdater,
      log: (message) => { writeLog(join(app.getPath('userData'), 'logs', 'updates.log'), `${new Date().toISOString()} ${message}`); },
      ready: (version) => {
        rebuildTray();
        pushState();
        if (Notification.isSupported()) {
          const shown = new Notification({ title: `fnloom ${version} is ready`, body: 'It installs when you quit fnloom. Click to restart now.' });
          shown.on('click', () => { installUpdate(); });
          shown.show();
        }
      },
    });
    updates.start();
  }
}

/** What the start page says about updates. */
function updatesView(policy: UpdatePolicy): { enabled: boolean; reason?: string } {
  return policy.enabled ? { enabled: true } : { enabled: false, reason: policy.reason };
}

/** The local hub's state in a few words. */
function localStatusText(state: LocalHubState): string {
  switch (state.status) {
    case 'running': return state.background === true ? `running in the background on port ${state.port}` : `running on port ${state.port}`;
    case 'starting': return 'starting…';
    case 'stopping': return 'stopping…';
    case 'failed': return 'couldn\'t start';
    case 'stopped': return 'stopped';
  }
}

/** `build-info.json` beside the app's code, written when it was built; undefined in development. */
function readBuildInfo(): BuildInfo | undefined {
  try {
    const info = BuildInfo.safeParse(JSON.parse(readFileSync(join(__dirname, 'build-info.json'), 'utf8')));
    return info.success ? info.data : undefined;
  } catch {
    return undefined;
  }
}

/** A path as the `file:` URL Electron reports for it. */
function fileUrl(path: string): string {
  return pathToFileURL(path).href;
}

/** End a process and everything it started. */
function killTree(pid: number): void {
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
  } else {
    // the hub leads its own process group (spawned detached), so this ends the systems it started too
    try { process.kill(-pid, 'SIGKILL'); } catch { try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ } }
  }
}

/** A log file's last lines (none when it doesn't read). */
function logTail(file: string, lines: number): string[] {
  try {
    const text = readFileSync(file, 'utf8');
    return text.slice(-16_384).split(/\r?\n/).filter((line) => line.trim() !== '').slice(-lines);
  } catch {
    return [];
  }
}

/** Append a line to a log file, starting a new one past 5 MB. */
function writeLog(file: string, line: string): void {
  try {
    mkdirSync(join(file, '..'), { recursive: true });
    if (existsSync(file) && statSync(file).size > 5 * 1024 * 1024) { renameSync(file, `${file}.1`); }
    appendFileSync(file, `${line}\n`);
  } catch { /* logging never stops the app */ }
}
