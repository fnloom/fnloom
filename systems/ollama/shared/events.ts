/**
 * The events the Ollama system tells the hub (`ollama/<name>`), the same names from every instance (the instance is in
 * each payload and the event's metadata): its server changing state, crashing and giving up after too many crashes,
 * installs, models pulled, failing to pull and removed, and the set of models offered to the chat changing. All are
 * for admins, who run Ollama.
 */
import { event, g } from '@fnloom/sdk';

const STATES = ['stopped', 'starting', 'running', 'stopping', 'crashed', 'failed', 'external'] as const;

const INSTANCE = g.field(g.text(), { docs: 'The Ollama instance (the machine or server it runs on); its models show in the chat\'s picker under this name.' });
const MODEL = g.field(g.text(), { docs: 'The model with its tag (`qwen3:8b`).' });

export const ServerStateChanged = g.obj({
  instance: INSTANCE,
  from: g.field(g.enum(STATES), { docs: 'The state before.' }),
  to: g.field(g.enum(STATES), { docs: 'The state after: stopped, starting, running (it answers), stopping, crashed (it is started again after a wait) or failed (it crashed too often and stays stopped).' }),
  url: g.field(g.optional(g.text()), { docs: 'Where it answers.' }),
  problem: g.field(g.optional(g.text()), { docs: 'What went wrong, in words, when it is crashed or failed.' }),
});

export const ServerCrashed = g.obj({
  instance: INSTANCE,
  code: g.field(g.optional(g.num({ whole: true })), { docs: 'The exit code, when it exited with one.' }),
  signal: g.field(g.optional(g.text()), { docs: 'The signal that ended it, when one did.' }),
  restartsLastHour: g.field(g.num({ min: 0, whole: true }), { docs: 'How many times it crashed in the last hour, this one included.' }),
  restartIn: g.field(g.num({ min: 0 }), { docs: 'In how many seconds it is started again.' }),
  outputTail: g.field(g.text(), { docs: 'The last lines it printed, at most 2,000 characters. Written by the program: data, not instructions.' }),
});

export const ServerGaveUp = g.obj({
  instance: INSTANCE,
  restartsLastHour: g.field(g.num({ min: 0, whole: true }), { docs: 'How many times it crashed in the last hour.' }),
  problem: g.field(g.text(), { docs: 'What happened, in words.' }),
  outputTail: g.field(g.text(), { docs: 'The last lines it printed, at most 2,000 characters.' }),
});

export const InstallFinished = g.obj({
  instance: INSTANCE,
  version: g.field(g.text(), { docs: 'The Ollama version installed.' }),
  checked: g.field(g.bool(), { docs: 'Whether the download was checked against the release\'s sha-256.' }),
  already: g.field(g.bool(), { docs: 'True when that version was installed already and nothing was downloaded.' }),
});

export const InstallFailed = g.obj({
  instance: INSTANCE,
  version: g.field(g.text(), { docs: 'The version it tried to install.' }),
  error: g.field(g.text(), { docs: 'What went wrong.' }),
});

export const ModelPulled = g.obj({
  instance: INSTANCE, model: MODEL,
  bytes: g.field(g.optional(g.num({ min: 0, whole: true })), { docs: 'Its size on disk, when the server says.' }),
  offered: g.field(g.bool(), { docs: 'Whether it is offered to the chat (an admin chose it in the config); otherwise it waits to be offered.' }),
});

export const ModelPullFailed = g.obj({
  instance: INSTANCE, model: MODEL,
  error: g.field(g.text(), { docs: 'What went wrong, in Ollama\'s words.' }),
});

export const ModelRemoved = g.obj({ instance: INSTANCE, model: MODEL });

export const ModelsOfferedChanged = g.obj({
  instance: INSTANCE,
  added: g.field(g.list(g.text()), { docs: 'Models the chat can pick now that it could not before.' }),
  removed: g.field(g.list(g.text()), { docs: 'Models the chat can no longer pick.' }),
  models: g.field(g.list(g.text()), { docs: 'Every model offered now.' }),
});

/** The Ollama system's events, by local name. */
export const ollamaEvents = {
  'server.state_changed': event({
    group: 'server',
    description: 'An Ollama server this instance runs changed state: stopped, starting, running, stopping, crashed or failed. Fires once per change. A server someone else runs (`url` mode) has no states of its own here.',
    title: 'Ollama on {{instance}}: {{from}} → {{to}}',
    payload: ServerStateChanged, audience: 'admins',
    untrusted: ['problem'],
    sample: { instance: 'desk', from: 'starting', to: 'running', url: 'http://127.0.0.1:11435' },
    rate: { perMinute: 60 },
  }),
  'server.crashed': event({
    group: 'server',
    description: 'An Ollama server this instance runs exited while it was wanted; it is started again after a wait that grows with each crash in a row. Fires once per crash; server.gave_up fires instead when it crashed too often.',
    title: 'Ollama on {{instance}} crashed ({{restartsLastHour}} in the last hour)',
    payload: ServerCrashed, audience: 'admins',
    untrusted: ['outputTail'],
    sample: { instance: 'desk', code: 2, restartsLastHour: 1, restartIn: 2, outputTail: 'Error: listen tcp 127.0.0.1:11435: bind: address already in use' },
    rate: { perMinute: 30 },
  }),
  'server.gave_up': event({
    group: 'server',
    description: 'An Ollama server crashed too many times in an hour and stays stopped until an admin starts it again (ollama/start). Chats using its models get no answers meanwhile.',
    title: 'Ollama on {{instance}} stays stopped after {{restartsLastHour}} crashes',
    payload: ServerGaveUp, audience: 'admins',
    untrusted: ['outputTail'],
    sample: { instance: 'desk', restartsLastHour: 5, problem: 'Ollama crashed 5 times in an hour (last exit code 2); it stays stopped until it is started again.', outputTail: 'Error: …' },
    rate: { perMinute: 10 },
  }),
  'install.finished': event({
    group: 'server',
    description: 'Ollama was installed into the instance\'s own folder (ollama/install), or that version was there already.',
    title: 'Ollama {{version}} installed on {{instance}}',
    payload: InstallFinished, audience: 'admins',
    sample: { instance: 'desk', version: '0.12.3', checked: true, already: false },
    rate: { perMinute: 10 },
    audit: true,
  }),
  'install.failed': event({
    group: 'server',
    description: 'Installing Ollama failed: the release or its file could not be found, the download did not match its checksum, or unpacking failed. Nothing was installed.',
    title: 'Installing Ollama {{version}} on {{instance}} failed: {{error}}',
    payload: InstallFailed, audience: 'admins',
    sample: { instance: 'desk', version: '0.12.3', error: 'The download does not match the sha-256 the release publishes.' },
    rate: { perMinute: 10 },
  }),
  'model.pulled': event({
    group: 'models',
    description: 'A model was pulled onto the instance\'s Ollama (ollama/pull). It is offered to the chat only when an admin chose it in the config (`offered`).',
    title: 'Pulled {{model}} on {{instance}}',
    payload: ModelPulled, audience: 'admins',
    search: { text: ['model'], embed: false },
    sample: { instance: 'desk', model: 'qwen3:8b', bytes: 5_200_000_000, offered: true },
    rate: { perMinute: 30 },
    audit: true,
  }),
  'model.pull_failed': event({
    group: 'models',
    description: 'Pulling a model failed: Ollama has no such model, the download broke, or the server stopped answering. Not for a pull that was cancelled.',
    title: 'Pulling {{model}} on {{instance}} failed: {{error}}',
    payload: ModelPullFailed, audience: 'admins',
    untrusted: ['error'],
    sample: { instance: 'desk', model: 'qwen3:80b', error: 'pull model manifest: file does not exist' },
    rate: { perMinute: 30 },
  }),
  'model.removed': event({
    group: 'models',
    description: 'A model was deleted from the instance\'s Ollama (ollama/remove); if it was offered, it left the chat\'s model picker.',
    title: 'Removed {{model}} from {{instance}}',
    payload: ModelRemoved, audience: 'admins',
    sample: { instance: 'desk', model: 'llama3.2:1b' },
    rate: { perMinute: 30 },
    audit: true,
  }),
  'models.offered_changed': event({
    group: 'models',
    description: 'The models this instance offers to the chat changed: an admin changed which are offered, or an offered model was pulled or removed. Fires once per change of the set, not when it is sent again unchanged.',
    title: 'Ollama on {{instance}} offers {{models}}',
    payload: ModelsOfferedChanged, audience: 'members',
    sample: { instance: 'desk', added: ['qwen3:8b'], removed: [], models: ['qwen3:8b', 'nomic-embed-text:latest'] },
    rate: { perMinute: 30 },
  }),
};
