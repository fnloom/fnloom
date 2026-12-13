### Config

A system declares what it needs before it can be used as `config: g.obj({ … })` (folders to serve, a database URL, an
API key). An admin sets the value in the hub (or a person does by asking in chat), checked against the type; until a
valid value is set the system shows as needing config and its fns, mentions and hooks are unavailable. The current
value is `ctx.config` in every context, typed; a run keeps the value it started with. Config lives in the hub's
database, never in a file of the system. Mark secrets plainly in the field docs; never log them.

The hub draws the config as a form from its gin type, on the review, system and pairing pages. A system whose config
needs more (a connection test, a picker that lists what the service has) draws its own: `system(name, {
configComponent: { component: 'connection', mode: 'replace', actions: ['test'] } })` names a component in its client's
`configs` (`client(contract, { configs: { connection: Component } })`), drawn instead of the form (`replace`) or under
it (`beside`). It gets `ConfigView` props (`defineProps<ConfigViewOf<typeof notes>>()`): `config` (as saved, then the
draft it handed back; undefined before the first save), its gin `type`, `validate(value)` (the type's problems, one per
line, `roots.0.path: …`) and `change(value)` to hand the edited config to the page, plus `system`. The page saves the
value, and the hub still checks it with the gin type before storing it. A secret field (`configSecrets`) comes as the
hub's kept marker (`SECRET_KEPT`); sending it back keeps the saved secret.

`actions` names the contract's actions the component may send with `system.send.<action>(input).result`: an admin's
checks on the config page (list folders, test a connection, look up what the service has). Unlike a chat's actions
they are answered at once, by the connected instance, even before the system has a valid config, and never from a
chat: the action's `ctx.session`, `ctx.state` and `ctx.delivery` throw, and so does `ctx.config` until one is saved,
so check the candidate the component sends rather than the saved config. A contract that names an action it doesn't
declare is refused. When the system isn't connected (a pairing still waiting) the call fails; say so and let the
person type the value.

#### The config kit

`@fnloom/sdk/client-ui` draws a config page the way the app draws its own settings (its tokens and controls, light and
dark, a phone first), so every system's settings read alike. Its parts take their value with `v-model` and say their
problem in words under the field:

- `ConfigPage`: the page, its sections in a column and a footer that stays in view saying what is unsaved and how many
  problems stop saving, with Discard and Save (the page saves; the component only calls `change`). `problems` are the
  component's own by field path (`ConfigProblems`); the type's are added for paths it says nothing about. A first run
  whose empty config already fits the type (every field has a default) can be saved as it stands: the footer says
  "Ready to save as it is" and Save keeps `{}`, so a component never hands an empty config back just to enable Save.
  `recommend` names a step the page still suggests ("Ready to save · search needs a key"). On a first run the fields
  hold their problems back until each is edited, or Save is pressed, which then shows them all instead of saving.
- `ConfigSection`: a title, one line saying what it is for, an `icon`, a `status` slot (a chip) and its fields as rows.
- `ConfigField` (a row: label, `help`, the control, `problem`), `ConfigText`, `ConfigSecret` (masked with show and
  hide; a kept secret reads "Set" with Replace and Clear and is never shown), `ConfigToggle`, `ConfigNumber` (a count
  with its `suffix`, or `kind: 'duration'` stored in ms, `kind: 'size'` stored in bytes, typed in a unit people read,
  with `fallback`, `min` and `max`) and `ConfigChoice` (`segmented`, `select`, or `cards` with a line per option).
- `ConfigList`: rows to add, remove and reorder (roots, hosts, servers), each drawn by its `item` slot.
- `ConfigPathPicker`: a folder on the machine the system runs on, typed or picked with Browse, which lists folders
  through a config action answering a `FolderList`; `check` (answering a `PathCheck`) says whether it is there and
  writable. A relative path is refused in words, never taken.
- `ConfigPeople`: people and groups searched by name (`kinds`, `max` 1 for one person), each a chip with their name;
  the config keeps their actor ids. It lists the hub's people as admins see them, through the app.
- `ConfigSync`: a syncing system's sync (`syncFns`) in words from its `SyncWords` (off until each person turns it on,
  how often, how far back, what it keeps) and the one admin setting, `syncMaxMegabytes`, typed in MB or GB.
- `ConfigCheck`: a Test connection button that runs a config action and shows it working, then a `ConfigStatus` chip
  (connected, needs sign-in, error) with the outcome's title and line (`CheckOutcome`). A check that isn't of a
  connection names its chip's word with `success` (`Works`, `Ready`, `Found`) and `failure`, and an outcome may
  name its own (`label`), so a test program or a price check never says "Connected".
- `ConfigAdvanced`: settings most people leave alone, folded away; `ConfigStart`: first-run guidance ("Start here: …").
- The app's `SignInApp` part (`useConfigParts().SignInApp`, `provider: 'google'`): how the hub signs in to a provider
  (fnloom.com, or the hub's own OAuth app: its client id and secret, a self-hosted server's address), as Settings ›
  Sign-in apps draws it, for a system whose people sign in to that provider. It is a hub setting shared by every such
  system, so it saves on its own, never with the page's Save.

Its logic is in `@fnloom/sdk/client-ui/state`: `problemsByPath(lines)` (validate's lines by field path),
`mergeProblems`, `problemAt(problems, 'roots.0.path')`, `countChanges(saved, draft)`, `isAbsolutePath`, `pathProblem`,
`folderName`, the units (`DURATION_UNITS`, `SIZE_UNITS`, `unitWords`) and `SECRET_KEPT`. fs's config page
(`systems/fs/client/FsConfig.vue`) uses all of it; the template's (`systems/template/client/ConfigForm.vue`, which
`harness system new` copies) is a small one to start from.

```vue
<script setup lang="ts">
import type { ConfigViewOf } from '@fnloom/sdk';
import { ConfigCheck, ConfigPage, ConfigSecret, ConfigSection, ConfigStart, ConfigText } from '@fnloom/sdk/client-ui';
import { mergeProblems, pathProblem, problemAt, problemsByPath, type CheckOutcome, type ConfigProblems } from '@fnloom/sdk/client-ui/state';
import { computed, ref, watch } from 'vue';
import type { notes } from '../shared/index.ts';

const props = defineProps<ConfigViewOf<typeof notes>>();
const config = computed(() => props.config ?? { folder: '', url: '', token: '' });
const set = (patch: Partial<typeof config.value>) => { props.change({ ...config.value, ...patch }); };
// its own checks in words, and the type's for the rest
const typed = ref<ConfigProblems>({});
watch(config, async (value) => { typed.value = problemsByPath(await props.validate(value)); }, { immediate: true });
const own = computed((): ConfigProblems => (pathProblem(config.value.folder) === '' ? {} : { folder: [pathProblem(config.value.folder)] }));
const problems = computed(() => mergeProblems(own.value, typed.value));
// the contract's `configComponent.actions` names `test`: sent at once, before there is a config
const test = async (): Promise<CheckOutcome> => {
  const found = await props.system.send.test({ url: config.value.url, token: config.value.token }).result;
  return found.ok ? { ok: true, title: `Connected as ${found.account}` } : { ok: false, title: 'It refused the token', status: 'needs-sign-in' };
};
</script>

<template>
  <ConfigPage :problems="problems">
    <ConfigStart v-if="props.config === undefined" title="Start here: connect your notes service" body="Paste its address and a token, then test it." />
    <ConfigSection title="Connection" about="Where your notes live, and how fnloom signs in.">
      <ConfigText :model-value="config.url" label="Address" type="url" :problem="problemAt(problems, 'url')" @update:model-value="set({ url: $event })" />
      <ConfigSecret :model-value="config.token" label="Token" required @update:model-value="set({ token: $event ?? '' })" />
      <ConfigCheck :run="test" :disabled="config.url === ''" wait-for="Type the address first." />
    </ConfigSection>
  </ConfigPage>
</template>
```

Every first-party system's config page is shot in its states by the `system-configs` UI feature (`npm run
ui-tests:configs`): a table per system in `ui-tests/system-configs/table.ts` sets the saved config and what its
config actions answer for each state.

### Events

`events` handles hub events by type, and the system is subscribed to exactly the types it handles: `message` (a chat
message), `run` (a run's status, progress, operations or cost changed), `resources` (resources changed), `system` (a
system connected, disconnected or was removed) and `fns` (fns were `added`, `removed`, or `changed`: saved again, or
their availability moved). The update that settles a run also says `notified`: whether it, or a run under it, told its
person something. Each handler is `async (event, ctx) => void`, with the event typed by its `type`. (Events systems
emit, and listening to them with `listens` and `on`, are **Hub events: emitting and listening**.)

### Record changes made outside the system: `onRecordChanged`

A system that keeps something in step with its own records (an index, a schedule, a sync's other side) is told when a
record of one of its own stored types is created, changed or removed by anyone else: the Data page,
`hub/records_save`, another system. Give the implementation `onRecordChanged(change, ctx)` (a `RecordChangedHandler`,
with the system context); the SDK then says so in the manifest (`recordChanges: true`), and only such a system is sent
them, never for a change it made itself, to every connected instance.

```ts
system.implement({
  fns: { … },
  onRecordChanged: async (change, ctx) => {
    if (change.type === contract.types.Task.name) { await reindex(ctx, change.id, change.after); }
  },
});
```

A `RecordChange` has the qualified `type`, the record `id`, `change` (`created`, `updated`, `removed`), the record's
`version` after it, its value `before` and `after` (absent for a creation and a removal), its `owner` (a person-owned
type), who made it (`by`, `bySystem`, `run`) and `at`. Delivery is at most once and never retried: a system that must
not miss one also reconciles from its records when it starts (`lifecycle.started`, reading `ctx.data.find` sorted by
`updatedAt`). A hub on an older link protocol sends none. In tests, `kit.recordChanged('<Type>', change)` sends one.

### Lifecycle

`lifecycle` handles moments in the system's life, each `async (ctx) => void` with the system context:

- `installed`: the first connect after being paired or installed, with a valid config;
- `started`: every connect with a valid config, once the contract is imported;
- `configured`: the config changed; `ctx.previous` is the value it replaced (or `undefined`). React if it matters
  (watch new folders, reconnect to a new database); runs already going keep their value;
- `stopping`: before it stops, with `ctx.reason` (`restart`, `upgrade`, `shutdown`, `removed`) and `ctx.timeout`;
- `upgraded`: the first start of a new version, with `ctx.from`;
- `uninstalled`: an admin removed it; clean up anything kept outside the hub.

<!-- include: scripts/docs/example/server/impl.ts#impl-lifecycle -->

### Data, cache and instances

The hub gives each installed instance its own folders, outside the package, so upgrades and rollbacks keep them:
`<hub data>/systems/<name>/instances/<instance>/{state,data,cache}`. Code reaches them through every context:

- `ctx.dataDir`: files that are the system's alone (its keys, a working copy of something it syncs). Data kept for
  people is never here: it is hub records (**Stored types and the data system**). Tables the system's code keeps for
  itself are a store (**A store of the system’s own**), never a database file of its own here. The hub exports this folder with the
  instance's config (`harness system export-data`) and installs it back.
- `ctx.cacheDir`: what can be made again (client builds, indexes). Never exported; may be cleared.
- `ctx.instance`: this instance's name, `main` for a system that runs one copy. Several copies of one system can be
  attached at once (a fleet: `fs@laptop`, `fs@desk`); fn names and refs stay the same, and the hub picks the instance
  for each call. Set `"instances": "many"` in `system.json` for a system meant to run as a fleet.

Open anything kept in `ctx.dataDir` lazily (one per folder) rather than at import time.
Outside the hub (a system started by hand) the folders default to `.harness/systems/<name>/<instance>/…`. Never write
into the system's own source folder at runtime.
