<script setup lang="ts">
/**
 * Settings › Updates (admins; the owner on a personal hub): this hub's version and the last check, an update found
 * with what's new and what it needs (a short stop, data changes, things to do), the compatibility check, installing,
 * the update in progress with the installer's questions (answered with the form their type asks for) and the work it
 * waits for (each run can be stopped), things to do after an update, backups of the whole hub (`BackupsCard`), history,
 * and the settings.
 */
import { RunId, type AutoInstallWhen, type Json } from '@fnloom/core';
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import ApprovalAsk from '../components/approvals/ApprovalAsk.vue';
import BackupsCard from './BackupsCard.vue';
import { useStores } from '../state/stores.ts';
import { UiBadge, UiBanner, UiButton, UiCard, UiSelect, UiSwitch, relativeTime } from '../ui/index.ts';
import { useNow } from '../ui/now.ts';

const { updates, toasts, identity } = useStores();
const view = updates.view;
const now = useNow(30_000);
const answers = ref<Record<string, Json | undefined>>({});

const available = computed(() => view.value?.available);
const current = computed(() => view.value?.current);
const report = computed(() => (view.value?.report?.to === available.value?.version ? view.value?.report : undefined));
const blocked = computed(() => report.value?.verdict === 'block');
/** Things to do before installing that are still open and block it. */
const beforeOpen = computed(() => (view.value?.actions ?? []).filter((a) => a.action.when === 'before' && a.action.blocking && a.status === 'open'));
const beforeActions = computed(() => (view.value?.actions ?? []).filter((a) => a.action.when === 'before'));
const afterActions = computed(() => (view.value?.actions ?? []).filter((a) => a.action.when !== 'before'));
const LEVEL = { pass: 'ok', info: 'neutral', warn: 'warn', block: 'danger' } as const;
const STATE: Readonly<Record<string, string>> = { done: 'Done', failed: 'Failed', interrupted: 'Stopped', cancelled: 'Not installed', 'rolled-back': 'Went back', 'done-with-problems': 'Updated, with a problem' };
/** Capabilities that let an installer read or change data directly: installing then needs a clear yes. */
const DATA_ACCESS = ['db.read', 'db.write'];
const dataAccess = computed(() => available.value?.extraCapabilities.filter((c) => DATA_ACCESS.includes(c)) ?? []);
const canGoBack = computed(() => view.value?.runtime?.previous !== undefined && view.value.rollback?.ok !== false);
const stateWord = (state: string): string => STATE[state] ?? 'In progress';

const checkOn = computed({ get: () => view.value?.settings.check ?? true, set: (check: boolean) => { void updates.setSettings({ check }); } });
const autoOn = computed({ get: () => view.value?.settings.autoInstall ?? false, set: (autoInstall: boolean) => { void updates.setSettings({ autoInstall }); } });
const beta = computed({ get: () => view.value?.settings.channel === 'beta', set: (on: boolean) => { void updates.setSettings({ channel: on ? 'beta' : 'stable' }); } });
const when = computed({ get: () => view.value?.settings.when ?? 'idle', set: (value: AutoInstallWhen) => { void updates.setSettings({ when: value }); } });
const dataChanges = computed({ get: () => view.value?.settings.dataChanges ?? 'ask', set: (value: 'ask' | 'install') => { void updates.setSettings({ dataChanges: value }); } });
const quiet = computed(() => view.value?.settings.quietHours ?? { start: '02:00', end: '05:00' });
const quietStart = computed({ get: () => quiet.value.start, set: (start: string) => { void updates.setSettings({ quietHours: { ...quiet.value, start } }); } });
const quietEnd = computed({ get: () => quiet.value.end, set: (end: string) => { void updates.setSettings({ quietHours: { ...quiet.value, end } }); } });
/** The quiet hours' zone: '' for the hub's (Settings › Hub), else one of their own. */
const quietZone = computed({
  get: () => quiet.value.timeZone ?? '',
  set: (zone: string) => { const { timeZone: _was, ...rest } = quiet.value; void updates.setSettings({ quietHours: zone === '' ? rest : { ...rest, timeZone: zone } }); },
});
const ZONES = computed(() => {
  const hub = identity.zone.value?.timeZone;
  const known = typeof Intl.supportedValuesOf === 'function' ? Intl.supportedValuesOf('timeZone') : [];
  const own = quiet.value.timeZone;
  return [
    { value: '', label: hub === undefined ? 'The hub’s time zone' : `The hub’s time zone (${hub.replaceAll('_', ' ')})` },
    ...[...new Set([...(own === undefined ? [] : [own]), ...known])].map((zone) => ({ value: zone, label: zone.replaceAll('_', ' ') })),
  ];
});
const WHEN_OPTIONS = [
  { value: 'idle' as const, label: "When I'm not using it" },
  { value: 'asap' as const, label: 'As soon as it is ready' },
  { value: 'quiet' as const, label: 'Only during quiet hours' },
];
const DATA_OPTIONS = [{ value: 'ask' as const, label: 'Ask me' }, { value: 'install' as const, label: 'Install them too (a copy of your data is made first)' }];
const HOURS = Array.from({ length: 24 }, (_, h) => { const value = `${String(h).padStart(2, '0')}:00`; return { value, label: value }; });
/** A setting the organization's policy locked. */
const locked = (name: string): boolean => view.value?.policy?.locked.locked.some((l) => l === name) ?? false;
const lockedNote = computed(() => view.value?.policy?.locked.by ?? 'Set by your organization');
const restore = computed(() => view.value?.restore);
const lostWords = computed(() => Object.entries(restore.value?.lost ?? {}).map(([kind, n]) => `${String(n)} ${kind}`).join(', '));
const confirmRestore = ref(false);
async function putBack(): Promise<void> {
  if ((await updates.restore()).ok) { confirmRestore.value = false; toasts.ok('Putting the copy back'); }
}

// while an update runs the hub stops and starts again: ask again every few seconds
let timer: ReturnType<typeof setInterval> | undefined;
onMounted(() => {
  void updates.load();
  void identity.loadZone();
  timer = setInterval(() => { if (current.value !== undefined) void updates.load(); }, 3_000);
});
onBeforeUnmount(() => { clearInterval(timer); });

async function install(): Promise<void> {
  const version = available.value?.version;
  // the button says what it allows: an installer that works on data directly is installed only with this yes
  if (version !== undefined && (await updates.install(version, dataAccess.value.length > 0)).ok) toasts.ok('Update started');
}
async function answer(ask: string): Promise<void> {
  const value = answers.value[ask];
  if (value !== undefined && (await updates.answer(ask, value)).ok) toasts.ok('Answer sent');
}
async function stop(run: string): Promise<void> {
  if ((await updates.stop(RunId.parse(run))).ok) toasts.ok('Stopped');
}
async function move(run: string): Promise<void> {
  if ((await updates.move(RunId.parse(run))).ok) toasts.ok('Moved to the new version');
}
/** Stop everything left on the old version: asked once more in place first. */
const confirmingFinish = ref(false);
async function finishDrain(): Promise<void> {
  confirmingFinish.value = false;
  if ((await updates.finishDrain()).ok) toasts.ok('The old version is finishing now');
}
</script>

<template>
  <div class="stack" data-testid="updates-section">
    <UiCard title="This hub" data-testid="updates-hub">
      <p class="line">fnloom <strong>{{ view?.version ?? '…' }}</strong> on the {{ view?.settings.channel === 'beta' ? 'beta' : 'stable' }} channel</p>
      <p v-if="view?.lastCheck" class="dim">
        <template v-if="view.lastCheck.ok">Checked {{ relativeTime(view.lastCheck.at, now) }}<template v-if="!available && !view.lastCheck.held">: up to date.</template></template>
        <template v-else>Couldn't check for updates ({{ relativeTime(view.lastCheck.at, now) }}): {{ view.lastCheck.error }}</template>
      </p>
      <p v-if="view?.lastCheck?.held" class="line" data-testid="updates-held">{{ view.lastCheck.held }}</p>
      <p v-for="skipped in view?.lastCheck?.unavailable ?? []" :key="skipped.version" class="dim" data-testid="updates-unavailable">Skipped {{ skipped.version }}: {{ skipped.why }}.</p>
      <template #footer>
        <UiButton icon="refresh" :disabled="updates.acting.busy.value" data-testid="updates-check" @click="updates.check()">Check now</UiButton>
      </template>
    </UiCard>

    <UiBanner v-if="updates.acting.problem.value !== ''" tone="danger">{{ updates.acting.problem.value }}</UiBanner>

    <UiCard v-if="current" :title="`Updating to ${current.to}`" :subtitle="current.step ?? ''" data-testid="updates-current">
      <div v-for="ask in view?.asks ?? []" :key="ask.id" class="ask" data-testid="updates-ask">
        <p class="line"><strong>{{ ask.title }}</strong></p>
        <p v-if="ask.why" class="dim">{{ ask.why }}</p>
        <ApprovalAsk :type="ask.type" :ident="ask.id" label="Your answer" @change="(value) => { answers[ask.id] = value; }" />
        <UiButton :disabled="answers[ask.id] === undefined || updates.acting.busy.value" @click="answer(ask.id)">Send</UiButton>
      </div>
      <template v-if="(view?.activity.length ?? 0) > 0">
        <p class="line">{{ current.rolling ? `Still running on ${current.from}: each moves to ${current.to} when it's done.` : `Still running on ${current.from}: they finish first, then fnloom stops briefly.` }}</p>
        <ul class="list" data-testid="updates-activity">
          <li v-for="item in view?.activity ?? []" :key="item.id">
            <span>{{ item.label }}</span>
            <span v-if="item.startedAt" class="dim"> · started {{ relativeTime(item.startedAt, now) }}</span>
            <UiButton v-if="item.kind === 'run' && item.movable === true" size="sm" variant="ghost" data-testid="updates-move" @click="move(item.id)">Move now</UiButton>
            <UiButton v-if="item.stoppable && item.kind === 'run'" size="sm" variant="ghost" @click="stop(item.id)">Stop</UiButton>
          </li>
        </ul>
        <template v-if="current.rolling">
          <div v-if="confirmingFinish" class="ask" data-testid="updates-finish-confirm">
            <p class="line">Agents still waiting move to {{ current.to }} now. Everything else still running on {{ current.from }} is stopped, and the people it belongs to are told.</p>
            <UiButton variant="danger" :disabled="updates.acting.busy.value" data-testid="updates-finish-drain" @click="finishDrain()">Stop everything</UiButton>
            <UiButton variant="ghost" @click="confirmingFinish = false">Keep waiting</UiButton>
          </div>
          <UiButton v-else variant="ghost" @click="confirmingFinish = true">Stop everything and finish now</UiButton>
        </template>
      </template>
    </UiCard>

    <UiCard v-else-if="available" :title="`fnloom ${available.version} is ready`" data-testid="updates-available">
      <div v-for="hop in available.notes" :key="hop.version" class="notes">
        <p class="line"><strong>{{ hop.notes.title }}</strong> <span class="dim">({{ hop.version }})</span></p>
        <p v-if="hop.notes.summary" class="dim">{{ hop.notes.summary }}</p>
        <ul class="list">
          <li v-for="(item, i) in hop.notes.items" :key="i"><UiBadge>{{ item.kind }}</UiBadge> {{ item.text }}</li>
        </ul>
      </div>
      <ul class="list facts">
        <li>Needs a short stop: fnloom stops, updates and starts again. Open windows reconnect by themselves.</li>
        <li v-if="available.frontendRefresh === 'required'">Open fnloom windows reload once when it finishes. What you're typing is kept.</li>
        <li v-for="change in available.destructive" :key="change.id">Changes your data: {{ change.keepsCopy === undefined ? change.what : `${change.what} ${change.keepsCopy}` }}</li>
        <li v-for="action in available.actions.filter((a) => a.when === 'before')" :key="action.id">Before installing: {{ action.text }}</li>
        <li v-if="dataAccess.length > 0" data-testid="updates-data-access">
          Its installer {{ dataAccess.includes('db.write') ? 'changes your data directly' : 'reads your data directly' }}<template v-if="available.updaterWhy">: {{ available.updaterWhy }}</template>. A copy of your data is made first.
        </li>
        <li v-else-if="available.extraCapabilities.length > 0">Its installer asks for more than usual: {{ available.extraCapabilities.join(', ') }}<template v-if="available.updaterWhy">: {{ available.updaterWhy }}</template>.</li>
      </ul>
      <div v-if="report" class="report" data-testid="updates-report">
        <p class="line"><strong>{{ blocked ? "Can't update yet" : report.verdict === 'warn' ? 'Needs you' : 'Ready to install' }}</strong></p>
        <ul class="list">
          <li v-for="item in report.items.filter((i) => i.level !== 'pass')" :key="item.id">
            <UiBadge :tone="LEVEL[item.level]">{{ item.level }}</UiBadge> {{ item.title }}<span v-if="item.detail" class="dim"> {{ item.detail }}</span><span v-if="item.fix" class="dim"> {{ item.fix.text }}</span>
          </li>
        </ul>
      </div>
      <UiBanner v-if="view && !view.install.ok" tone="warn">{{ view.install.why }}</UiBanner>
      <UiBanner v-else-if="beforeOpen.length > 0" tone="warn" data-testid="updates-before-open">Do the things listed under “To do before installing” first, then install.</UiBanner>
      <template #footer>
        <UiButton variant="ghost" :disabled="updates.acting.busy.value" data-testid="updates-compatibility" @click="updates.compatibility()">Check compatibility</UiButton>
        <UiButton :disabled="updates.acting.busy.value || blocked || beforeOpen.length > 0 || !view?.install.ok" data-testid="updates-install" @click="install">{{ dataAccess.length > 0 ? 'Allow and install now' : 'Install now' }}</UiButton>
      </template>
    </UiCard>

    <UiCard v-if="beforeActions.length > 0" title="To do before installing" data-testid="updates-before-actions">
      <ul class="list">
        <li v-for="action in beforeActions" :key="action.id">
          {{ action.action.text }}
          <UiButton size="sm" variant="ghost" @click="updates.done(action.id, false)">Done</UiButton>
          <UiButton v-if="!action.action.blocking" size="sm" variant="ghost" @click="updates.done(action.id, true)">Skip</UiButton>
        </li>
      </ul>
    </UiCard>

    <UiCard v-if="afterActions.length > 0" title="To do after an update" data-testid="updates-actions">
      <ul class="list">
        <li v-for="action in afterActions" :key="action.id">
          {{ action.action.text }}
          <UiButton size="sm" variant="ghost" @click="updates.done(action.id, false)">Done</UiButton>
          <UiButton v-if="!action.action.blocking" size="sm" variant="ghost" @click="updates.done(action.id, true)">Skip</UiButton>
        </li>
      </ul>
    </UiCard>

    <BackupsCard />

    <UiCard title="Settings" data-testid="updates-settings">
      <UiBanner v-if="view?.policy" tone="neutral" data-testid="updates-policy">
        {{ lockedNote }}<template v-if="view.policy.locked.locked.length > 0">: some settings here can't be changed.</template>
        <template v-if="!view.policy.window.open"> Updates install only in your organization's maintenance window<template v-if="view.policy.window.next">, next {{ new Date(view.policy.window.next).toLocaleString() }}</template>.</template>
        <template v-if="view.policy.approval"> Installs are approved by your organization first, after a dry run.</template>
        <template v-if="view.policy.notAllowed"> The update found isn't allowed here: {{ view.policy.notAllowed }}</template>
      </UiBanner>
      <UiSwitch v-model="checkOn" :disabled="locked('check')" label="Check for updates" description="Looks for new versions on fnloom.com every few hours. Nothing about this hub is sent." />
      <UiSwitch v-model="autoOn" :disabled="locked('autoInstall')" label="Install updates automatically" description="Off: you choose when to install. On: updates install by themselves, and wait for you when one changes your data, asks you something or needs something done first." />
      <template v-if="autoOn">
        <UiSelect v-model="when" :options="WHEN_OPTIONS" :disabled="locked('when')" label="When" hint="Updates that need a short stop, or open windows to reload, install in the quiet hours." data-testid="updates-when" />
        <div class="hours">
          <UiSelect v-model="quietStart" :options="HOURS" :disabled="locked('quietHours')" label="Quiet hours from" size="sm" />
          <UiSelect v-model="quietEnd" :options="HOURS" :disabled="locked('quietHours')" label="to" size="sm" />
          <UiSelect v-model="quietZone" :options="ZONES" :disabled="locked('quietHours')" label="in" size="sm" data-testid="updates-quiet-zone" />
        </div>
        <UiSelect v-model="dataChanges" :options="DATA_OPTIONS" :disabled="locked('dataChanges')" label="Updates that change data" data-testid="updates-data-changes" />
        <p v-if="view?.auto?.waiting" class="dim" data-testid="updates-auto-waiting">
          {{ view.auto.waiting }}<template v-if="view.auto.at"> ({{ new Date(view.auto.at).toLocaleString() }})</template>
        </p>
      </template>
      <UiSwitch v-model="beta" :disabled="locked('channel')" label="Beta versions" description="Get versions before they are released to everyone." />
    </UiCard>

    <UiCard v-if="(view?.history.length ?? 0) > 0" title="History" data-testid="updates-history">
      <ul class="list">
        <li v-for="row in view?.history ?? []" :key="row.id">
          {{ row.from }} → {{ row.to }} · <UiBadge :tone="row.state === 'done' ? 'ok' : row.state === 'failed' ? 'danger' : 'neutral'">{{ stateWord(row.state) }}</UiBadge>
          <span class="dim"> {{ relativeTime(row.startedAt, now) }}<template v-if="row.outcome"> · {{ row.outcome }}</template></span>
        </li>
      </ul>
      <p v-if="view?.rollback && !view.rollback.ok" class="dim" data-testid="updates-rollback-why">{{ view.rollback.why }}</p>
      <div v-if="restore && confirmRestore" class="ask" data-testid="updates-restore-confirm">
        <p class="line"><strong>Put back the copy from {{ new Date(restore.madeAt).toLocaleString() }} and go back to {{ restore.version }}?</strong></p>
        <p class="dim">{{ lostWords === '' ? 'No chats, messages, runs or records were added or changed since the copy was made.' : `Made or changed since the copy, and not in it: ${lostWords}.` }} Changes to settings, people, fns and systems since then aren't counted here, and go back too. The data as it is now is kept beside the copy, not deleted. fnloom stops for a short while.</p>
      </div>
      <template v-if="canGoBack || restore" #footer>
        <UiButton v-if="canGoBack" variant="ghost" :disabled="updates.acting.busy.value" data-testid="updates-rollback" @click="updates.rollback()">Go back to {{ view?.runtime?.previous?.version }}</UiButton>
        <UiButton v-if="restore && !confirmRestore" variant="ghost" :disabled="updates.acting.busy.value" data-testid="updates-restore" @click="confirmRestore = true">Restore backup</UiButton>
        <template v-if="restore && confirmRestore">
          <UiButton variant="ghost" @click="confirmRestore = false">Cancel</UiButton>
          <UiButton :disabled="updates.acting.busy.value" data-testid="updates-restore-yes" @click="putBack">Put the copy back</UiButton>
        </template>
      </template>
    </UiCard>
  </div>
</template>

<style scoped>
.stack { display: grid; gap: var(--space-4); }
.line { margin: 0; }
.dim { color: var(--text-dim); }
.list { display: grid; gap: var(--space-2); margin: var(--space-2) 0 0; padding: 0; list-style: none; }
.list li { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); overflow-wrap: anywhere; }
.notes + .notes { margin-top: var(--space-3); }
.facts { margin-top: var(--space-3); }
.report { margin-top: var(--space-3); }
.ask { display: grid; gap: var(--space-2); margin-bottom: var(--space-3); }
.hours { display: flex; flex-wrap: wrap; gap: var(--space-3); }
</style>
