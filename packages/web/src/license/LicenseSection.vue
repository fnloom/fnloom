<script setup lang="ts">
/**
 * Settings › License (admins; the owner on a personal hub): enter a license (paste it, or choose its file), see what it
 * says (who it is for, its edition, how many people, until when its updates come) and how it checks out, install what
 * its issuer offers for it, and start the hub again so that loads. An extension shows its own view of its license
 * under it (the `settings.license` slot). A license an extension's own setting holds wins over the one entered here.
 */
import { computed, onMounted, ref } from 'vue';
import { useLive } from '../app/live.ts';
import ExtensionSlot from '../extensions/ExtensionSlot.vue';
import { useStores } from '../state/stores.ts';
import { UiBadge, UiBanner, UiButton, UiCard, UiTextarea, relativeTime } from '../ui/index.ts';
import { useNow } from '../ui/now.ts';

const { license: store, toasts } = useStores();
const view = store.view;
const releases = store.releases;
const now = useNow(30_000);
const text = ref('');
const file = ref<HTMLInputElement | null>(null);
const entered = computed(() => view.value?.license);

const STATE = { good: ['Good', 'ok'], expired: ['Ended', 'warn'], refused: ['Not accepted', 'danger'], revoked: ['Taken back', 'danger'] } as const;
const state = computed(() => (entered.value === undefined ? undefined : STATE[entered.value.state]));
/** A date as people read it. */
const day = (iso: string | undefined): string => (iso === undefined || iso === '' ? '' : new Date(iso).toLocaleDateString(undefined, { year: 'numeric', month: 'long', day: 'numeric', timeZone: 'UTC' }));
/** An edition's name as written: `pro` → Pro. */
const edition = computed(() => (entered.value?.edition === undefined ? undefined : entered.value.edition.charAt(0).toUpperCase() + entered.value.edition.slice(1)));
/** The release offered is the one running already. */
const pickRunning = computed(() => view.value?.installed.some((one) => one.running && one.version === releases.value?.pick) === true);
const waiting = ref(false);

// after an install the hub stops and starts again: ask again every few seconds until it answers with the package loaded
onMounted(() => { void store.load(); });
useLive(() => {
  void store.load().then((outcome) => { if (outcome.ok && !outcome.value.restartNeeded) { waiting.value = false; toasts.ok('The hub started again'); } });
}, 3_000, () => waiting.value);

async function enter(): Promise<void> {
  if (text.value.trim() === '') return;
  if ((await store.enter(text.value)).ok) { text.value = ''; toasts.ok('License entered'); }
}

/** Read a chosen license file into the box, then enter it. */
async function chosen(event: Event): Promise<void> {
  const picked = event.target instanceof HTMLInputElement ? event.target.files?.[0] : undefined;
  if (picked === undefined) return;
  if (picked.size > 20_000) { toasts.error('That file is too large to be a license.'); return; }
  text.value = (await picked.text()).trim();
  if (file.value !== null) file.value.value = '';
  await enter();
}

async function remove(): Promise<void> {
  if ((await store.remove()).ok) toasts.ok('License removed');
}

async function check(): Promise<void> {
  if ((await store.check()).ok) toasts.ok('Checked');
}

async function install(version?: string): Promise<void> {
  const outcome = await store.install(version);
  if (!outcome.ok) return;
  if (outcome.value.canRestart) { waiting.value = true; toasts.ok('Installed: the hub is starting again'); } else { toasts.ok('Installed: start the hub again to use it'); }
}

async function restart(): Promise<void> {
  if ((await store.restart()).ok) { waiting.value = true; toasts.ok('The hub is starting again'); }
}
</script>

<template>
  <div class="stack" data-testid="license-section">
    <UiBanner v-if="view?.fromSettings" tone="neutral" icon="info">
      A license is set in this hub's settings, and it is used first. A license entered here is used while that one has ended, was refused or was taken back, or once the setting is cleared.
    </UiBanner>

    <UiCard title="License" data-testid="license-card">
      <template v-if="entered">
        <p class="who">
          <strong>{{ entered.customer }}</strong>
          <UiBadge v-if="state" :tone="state[1]" data-testid="license-state">{{ state[0] }}</UiBadge>
        </p>
        <dl class="facts" data-testid="license-facts">
          <template v-if="edition"><dt>Edition</dt><dd>{{ edition }}</dd></template>
          <dt>People</dt><dd>Up to {{ entered.people ?? entered.seats }}</dd>
          <template v-if="entered.updatesUntil">
            <dt>Updates until</dt>
            <dd>
              {{ day(entered.updatesUntil) }}
              <UiBadge v-if="entered.updates === 'ended'" tone="warn">Ended</UiBadge>
              <UiBadge v-else-if="entered.updates === 'ending'" tone="warn">Ending soon</UiBadge>
            </dd>
          </template>
          <dt>Ends</dt><dd>{{ entered.forever ? 'Never' : day(entered.expires) }}</dd>
          <dt>Issued</dt><dd>{{ day(entered.issued) }}</dd>
        </dl>
        <UiBanner v-if="entered.problem" :tone="entered.state === 'expired' ? 'warn' : 'danger'" data-testid="license-problem">{{ entered.problem }}</UiBanner>
        <p v-if="entered.updates === 'ended'" class="dim note">
          This hub keeps what it has on the versions released before the updates ended. Newer versions of fnloom run without it until the updates are renewed.
        </p>
        <p v-if="view?.revocationsOn && view.revocations" class="dim note" data-testid="license-revocations">
          <template v-if="view.revocations.ok">Checked with its issuer {{ relativeTime(view.revocations.at, now) }}.</template>
          <template v-else>Its issuer couldn't be reached {{ relativeTime(view.revocations.at, now) }}; it keeps working, and is checked again later.</template>
        </p>
      </template>
      <p v-else class="dim">No license is entered on this hub. Paste one, or choose its file.</p>

      <form class="enter" @submit.prevent="enter">
        <UiTextarea
          v-model="text" :label="entered ? 'Replace it with another license' : 'License'" placeholder="fl1.…" :rows="3" :max-rows="6"
          :error="store.acting.problem.value" data-testid="license-input"
        />
        <div class="actions">
          <UiButton type="submit" variant="primary" icon="key" :loading="store.acting.busy.value" :disabled="text.trim() === ''" data-testid="license-enter">Enter license</UiButton>
          <UiButton icon="upload" @click="file?.click()">Choose its file</UiButton>
          <input ref="file" class="hidden" type="file" accept=".license,.txt,text/plain" data-testid="license-file" @change="chosen">
          <UiButton v-if="entered" icon="refresh" variant="ghost" :loading="store.acting.busy.value" data-testid="license-check" @click="check">Check again</UiButton>
          <UiButton v-if="entered" icon="trash" variant="ghost" data-testid="license-remove" @click="remove">Remove</UiButton>
        </div>
      </form>
    </UiCard>

    <UiCard v-if="entered && entered.state !== 'refused'" title="Install" subtitle="What this license comes with, from its issuer: downloaded, checked against its issuer's signature, and kept in this hub's data folder." data-testid="license-install">
      <ul v-if="view && view.installed.length > 0" class="installed">
        <li v-for="one in view.installed" :key="one.name">
          <strong>{{ one.name }}</strong> {{ one.version }}
          <UiBadge v-if="one.running" tone="ok">Running</UiBadge>
          <UiBadge v-else-if="one.skipped" tone="warn">Not loaded</UiBadge>
          <UiBadge v-else tone="neutral">Starts with the hub</UiBadge>
          <p v-if="one.skipped" class="dim note">{{ one.skipped }}</p>
        </li>
      </ul>
      <UiBanner v-if="waiting" tone="neutral" icon="clock">The hub is starting again. This page follows it.</UiBanner>
      <UiBanner v-else-if="view?.restartNeeded" tone="warn">
        Installed. It is used once the hub starts again.
        <template #actions>
          <UiButton v-if="view.canRestart" size="sm" icon="refresh" data-testid="license-restart" @click="restart">Start the hub again</UiButton>
        </template>
      </UiBanner>
      <template v-if="releases">
        <UiBanner v-if="releases.problem" tone="warn" data-testid="license-releases-problem">{{ releases.problem }}</UiBanner>
        <p v-else-if="releases.pick" class="line">Version {{ releases.pick }} is the newest this license covers that runs on fnloom {{ view?.version }}.</p>
      </template>
      <div class="actions">
        <UiButton v-if="!releases || !releases.pick" icon="search" :loading="store.finding.busy.value" data-testid="license-find" @click="store.findReleases()">See what it comes with</UiButton>
        <UiButton
          v-else variant="primary" icon="download" :loading="store.acting.busy.value" :disabled="waiting || pickRunning"
          data-testid="license-install-button" @click="install(releases.pick)"
        >
          Install {{ releases.pick }}
        </UiButton>
      </div>
      <UiBanner v-if="store.finding.problem.value !== ''" tone="danger">{{ store.finding.problem.value }}</UiBanner>
      <p v-if="view && !view.canRestart" class="dim note">This hub can't start itself again: after installing, stop it and start it again.</p>
    </UiCard>

    <ExtensionSlot name="settings.license" />
  </div>
</template>

<style scoped>
.stack { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(100%, 34rem), 1fr)); align-items: start; gap: var(--space-4); }
.stack > :deep(.ui-banner) { grid-column: 1 / -1; }
.who { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); margin: 0 0 var(--space-3); overflow-wrap: anywhere; }
.facts { display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: var(--space-2) var(--space-4); margin: 0 0 var(--space-3); font-size: var(--text-sm); }
.facts dt { color: var(--text-dim); }
.facts dd { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); margin: 0; }
.enter { display: grid; gap: var(--space-3); margin-top: var(--space-3); }
.actions { display: flex; flex-wrap: wrap; gap: var(--space-2); margin-top: var(--space-3); }
.installed { margin: 0 0 var(--space-3); padding: 0; list-style: none; display: grid; gap: var(--space-2); }
.hidden { display: none; }
.dim { color: var(--text-dim); }
.line { margin: var(--space-2) 0 0; }
.note { margin: var(--space-2) 0 0; font-size: var(--text-xs); }
@media (max-width: 420px) { .facts { grid-template-columns: minmax(0, 1fr); } }
</style>
