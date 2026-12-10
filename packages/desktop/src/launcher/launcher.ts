/**
 * The start page: which hub to open (this computer's, or one elsewhere), the local hub's folders and state, and the
 * app's own settings. Everything it does goes through `window.fnloomLauncher` (`preload.ts`) to the main process.
 */

interface HubState {
  readonly status: 'stopped' | 'starting' | 'running' | 'stopping' | 'failed';
  readonly port?: number;
  readonly url?: string;
  readonly external?: boolean;
  readonly background?: boolean;
  readonly problem?: string;
}

interface BackgroundState {
  readonly supported: boolean;
  readonly on: boolean;
  readonly ask: boolean;
  readonly busy?: 'turning-on' | 'turning-off' | 'stopping';
  readonly problem?: string;
}

interface LauncherState {
  readonly version: string;
  readonly local: {
    readonly state: HubState;
    readonly data: string;
    readonly root: string;
    readonly dataChosen: boolean;
    readonly rootChosen: boolean;
    readonly network: boolean;
    /** Windows Firewall and phones (Windows, network on): `blocked` shows how to let them in. */
    readonly firewall?: 'open' | 'blocked' | 'unknown';
    readonly recent: readonly string[];
  };
  readonly background: BackgroundState;
  readonly hubs: readonly { url: string; name: string; lastUsed: number }[];
  readonly launchAtLogin: boolean;
  readonly closeToTray: boolean;
  readonly updates: { readonly enabled: boolean; readonly reason?: string; readonly ready?: string };
  readonly notice?: string;
  /** Set while the first start asks where the fs system works: the folder shown. */
  readonly firstRun?: { readonly folder: string };
}

interface Launcher {
  state(): Promise<LauncherState | undefined>;
  onState(listener: (state: LauncherState) => void): void;
  act(action: string, ...args: unknown[]): Promise<{ ok?: boolean; problem?: string; ran?: boolean } | undefined>;
}

const launcher = (window as unknown as { fnloomLauncher: Launcher }).fnloomLauncher;

function element<T extends HTMLElement>(id: string): T {
  const found = document.getElementById(id);
  if (found === null) { throw new Error(`#${id} is missing`); }
  return found as T;
}

let busy = false;

/** Run an action, keeping the page from sending another while it runs. */
async function act(action: string, ...args: unknown[]): Promise<{ ok?: boolean; problem?: string; ran?: boolean } | undefined> {
  if (busy) { return undefined; }
  busy = true;
  try { return await launcher.act(action, ...args); } finally { busy = false; }
}

const STATUS: Record<HubState['status'], { text: (state: HubState) => string; tone: string }> = {
  stopped: { text: () => 'Stopped', tone: 'idle' },
  starting: { text: () => 'Starting…', tone: 'busy' },
  running: {
    text: (state) => (state.background === true ? `Running in the background on port ${String(state.port)}`
      : state.external === true ? `Running on port ${String(state.port)} (started outside the app)` : `Running on port ${String(state.port)}`),
    tone: 'ok',
  },
  stopping: { text: () => 'Stopping…', tone: 'busy' },
  failed: { text: () => 'Couldn\'t start', tone: 'bad' },
};

function render(state: LauncherState): void {
  const hub = state.local.state;
  const status = element('local-status');
  status.textContent = STATUS[hub.status].text(hub);
  status.dataset['tone'] = STATUS[hub.status].tone;

  const open = element<HTMLButtonElement>('open-local');
  open.textContent = hub.status === 'running' ? 'Open' : hub.status === 'starting' ? 'Starting…' : 'Start and open';
  open.disabled = hub.status === 'starting' || hub.status === 'stopping';

  const toggle = element<HTMLButtonElement>('toggle-local');
  const running = hub.status === 'running' || hub.status === 'starting';
  toggle.textContent = running ? 'Stop' : 'Start';
  const busy = state.background.busy !== undefined;
  toggle.disabled = busy || hub.status === 'stopping' || (hub.status === 'running' && hub.external === true && hub.background !== true);
  toggle.dataset['action'] = running ? 'stop-local' : 'start-local';
  const restart = element<HTMLButtonElement>('restart-local');
  restart.hidden = !state.background.on || hub.status !== 'running';
  restart.disabled = busy;

  element('background-choice').hidden = !state.background.supported;
  const background = element<HTMLInputElement>('background');
  background.checked = state.background.busy === 'turning-on' || (state.background.on && state.background.busy !== 'turning-off');
  background.disabled = busy;
  const backgroundProblem = element('background-problem');
  backgroundProblem.hidden = state.background.problem === undefined;
  backgroundProblem.textContent = state.background.problem ?? '';
  // one question at a time: the folder first (turning the background on asks it too)
  element('first-run-background').hidden = !state.background.ask || state.firstRun !== undefined;

  element('local-problem').hidden = hub.status !== 'failed';
  element('local-problem-text').textContent = hub.problem?.split('\n\n')[0] ?? '';
  element('local-recent').textContent = state.local.recent.join('\n');

  element('root-path').textContent = state.local.root;
  element('data-path').textContent = state.local.data;
  element('reset-root').hidden = !state.local.rootChosen;
  element('reset-data').hidden = !state.local.dataChosen;
  element<HTMLInputElement>('network').checked = state.local.network;
  element('firewall').hidden = !state.local.network || state.local.firewall !== 'blocked';

  // the first start's question replaces the cards until it is answered
  const asking = state.firstRun !== undefined;
  element('first-run').hidden = !asking;
  element('first-run-folder').textContent = state.firstRun?.folder ?? '';
  element('local-card').hidden = asking;
  element('remote-card').hidden = asking;

  const notice = element('notice');
  notice.hidden = state.notice === undefined;
  notice.textContent = state.notice ?? '';

  const list = element('hubs');
  list.replaceChildren(...state.hubs.map((remembered) => {
    const item = document.createElement('li');
    const who = document.createElement('div');
    who.className = 'who';
    const name = document.createElement('strong');
    name.textContent = remembered.name;
    const url = document.createElement('span');
    url.textContent = remembered.url;
    who.append(name, url);
    const openIt = document.createElement('button');
    openIt.type = 'button';
    openIt.className = 'primary';
    openIt.textContent = 'Open';
    openIt.addEventListener('click', () => { void act('open-hub', remembered.url); });
    const forget = document.createElement('button');
    forget.type = 'button';
    forget.className = 'link';
    forget.textContent = 'Forget';
    forget.setAttribute('aria-label', `Forget ${remembered.name}`);
    forget.addEventListener('click', () => { void act('forget', remembered.url); });
    item.append(who, openIt, forget);
    return item;
  }));

  element<HTMLInputElement>('launch-at-login').checked = state.launchAtLogin;
  element<HTMLInputElement>('close-to-tray').checked = state.closeToTray;
  element('version').textContent = `Version ${state.version}`;
  element('updates').textContent = state.updates.ready !== undefined
    ? `Version ${state.updates.ready} is ready to install.`
    : state.updates.enabled ? 'Updates install on their own.' : state.updates.reason ?? '';
  element('check-updates').hidden = !state.updates.enabled || state.updates.ready !== undefined;
  element('install-update').hidden = state.updates.ready === undefined;
}

element('open-local').addEventListener('click', () => { void act('open-local'); });
element('toggle-local').addEventListener('click', (event) => {
  const action = (event.currentTarget as HTMLElement).dataset['action'];
  if (action !== undefined) { void act(action); }
});
element('first-run-use').addEventListener('click', () => { void act('first-run-use'); });
element('first-run-choose').addEventListener('click', () => { void act('first-run-choose'); });
element('first-run-cancel').addEventListener('click', () => { void act('first-run-cancel'); });
element('restart-local').addEventListener('click', () => { void act('restart-local'); });
element<HTMLInputElement>('background').addEventListener('change', (event) => { void act('background', (event.target as HTMLInputElement).checked); });
element('ask-background-continue').addEventListener('click', () => { void act('background', element<HTMLInputElement>('ask-background').checked); });
element('show-log').addEventListener('click', () => { void act('show-log'); });
for (const button of document.querySelectorAll<HTMLButtonElement>('[data-folder]')) {
  button.addEventListener('click', () => { void act(`${button.dataset['do'] ?? 'choose'}-folder`, button.dataset['folder']); });
}
element('allow-firewall').addEventListener('click', () => {
  const problem = element('firewall-problem');
  void act('allow-firewall').then((result) => {
    problem.hidden = result?.problem === undefined;
    problem.textContent = result?.problem ?? '';
  });
});
element<HTMLInputElement>('network').addEventListener('change', (event) => { void act('network', (event.target as HTMLInputElement).checked); });
element<HTMLInputElement>('launch-at-login').addEventListener('change', (event) => { void act('launch-at-login', (event.target as HTMLInputElement).checked); });
element<HTMLInputElement>('close-to-tray').addEventListener('change', (event) => { void act('close-to-tray', (event.target as HTMLInputElement).checked); });
element('check-updates').addEventListener('click', () => {
  void act('check-updates').then((result) => { if (result?.ran === false) { element('updates').textContent = 'Couldn\'t check for updates just now.'; } });
});
element('install-update').addEventListener('click', () => { void act('install-update'); });
element<HTMLFormElement>('connect').addEventListener('submit', (event) => {
  event.preventDefault();
  const url = element<HTMLInputElement>('hub-url').value;
  const name = element<HTMLInputElement>('hub-name').value;
  const problem = element('connect-problem');
  void act('connect', url, name).then((result) => {
    problem.hidden = result?.problem === undefined;
    problem.textContent = result?.problem ?? '';
  });
});

launcher.onState(render);
void launcher.state().then((state) => { if (state !== undefined) { render(state); } });
