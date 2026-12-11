<script setup lang="ts">
/**
 * outlook-calendar's config page, drawn with the SDK's config kit. Most of a calendar's setup is each person's own
 * (they connect their Microsoft account and pick their calendars on the Outlook Calendar page), so the page says that
 * first, then how people sign in (through fnloom.com, or the hub's own Microsoft app in Settings › Hub › Sign-in apps)
 * and what each way may do, then the one thing this config holds: the Entra app older connections were made with and
 * who may connect through it, checked with Microsoft. Under Advanced: the old sign-in address, and the tunables set on
 * the machine the system runs on (read only).
 */
import { machineFacts, type MachineSettingsValue } from '@fnloom/calendar-kit/config';
import type { ConfigViewOf } from '@fnloom/sdk';
import { ConfigAdvanced, ConfigCheck, ConfigChoice, ConfigField, ConfigPage, ConfigSecret, ConfigSection, ConfigStart, ConfigSync, ConfigText } from '@fnloom/sdk/client-ui';
import { problemAt, problemsByPath, useConfigParts, type CheckOutcome, type ConfigProblems } from '@fnloom/sdk/client-ui/state';
import { APP_PARTS } from '@fnloom/sdk';
import { computed, inject, onMounted, ref, watch } from 'vue';
import { CALENDAR_SYNC_WORDS, type outlookCalendar } from '../shared/index.ts';
import {
  canCheck, EMPTY_CONFIG, outlookOutcome, outlookProblems, SIGN_IN_APPS_HREF, SIGN_IN_GUIDE, SIGN_IN_WAYS, TENANT_OPTIONS, tenantChoice, withSyncLimit, withText, type OutlookCalendarConfig, type TextKey,
} from './config.ts';

const props = defineProps<ConfigViewOf<typeof outlookCalendar>>();
const { Button, Badge, Banner, Icon, Facts } = useConfigParts();

// the system's own page in the menu, where each person connects (absent outside the app)
const connectPage = inject(APP_PARTS, undefined)?.href({ connect: 'outlook-calendar' });

const config = computed((): OutlookCalendarConfig => props.config ?? EMPTY_CONFIG);
const first = computed(() => props.config === undefined);
function text(key: TextKey, value: string | undefined): void {
  props.change(withText(config.value, key, value));
}

// ── problems: ours in words; a field shows the type's where we say nothing ──
const typed = ref<ConfigProblems>({});
watch(config, async (value) => { typed.value = problemsByPath(await props.validate(value)); }, { immediate: true });
const own = computed(() => outlookProblems(config.value));
const at = (path: string): string => problemAt(own.value, path) || problemAt(typed.value, path);

// ── who may connect: Microsoft's three words, or one directory typed in ──
const directoryChosen = ref(tenantChoice(config.value.tenant) === 'directory');
const tenant = computed({
  get: (): string => (directoryChosen.value ? 'directory' : tenantChoice(config.value.tenant)),
  set: (choice: string) => {
    directoryChosen.value = choice === 'directory';
    if (choice === 'directory') { if (tenantChoice(config.value.tenant) !== 'directory') { text('tenant', undefined); } return; }
    text('tenant', choice === 'common' ? undefined : choice);
  },
});

// ── the older connections' app, checked with Microsoft ──
const hasApp = computed(() => (config.value.clientId ?? '') !== '' || (config.value.clientSecret ?? '') !== '');
const check = async (): Promise<CheckOutcome> => {
  const answer = await props.system.send.check_client({
    clientId: config.value.clientId ?? '', clientSecret: config.value.clientSecret ?? '', ...(config.value.tenant === undefined ? {} : { tenant: config.value.tenant }),
  }).result;
  return outlookOutcome(answer);
};

// ── the machine's tunables, read when the page opens ──
const machine = ref<MachineSettingsValue | undefined>();
const machineProblem = ref('');
onMounted(async () => {
  try { machine.value = await props.system.send.machine({}).result; } catch { machineProblem.value = 'outlook-calendar isn’t connected, so the machine’s settings can’t be read now.'; }
});
const advancedOpen = ref(config.value.hubUrl !== undefined);
</script>

<template>
  <ConfigPage :problems="own" recommend="check how people sign in to Microsoft" testid="outlook-calendar-config">
    <ConfigStart
      v-if="first" icon="calendar" title="Start here: there’s usually nothing to set"
      body="Outlook Calendar is set up by each person, not here: they connect their own Microsoft account (work, school or personal) and pick their calendars on the Outlook Calendar page."
      :steps="['Save to switch the calendar on with the defaults.', 'Choose how people sign in to Microsoft in Settings › Hub › Sign-in apps (through fnloom.com works as it is).', 'Each person opens Outlook Calendar in the menu and connects their account.']"
    >
      <component :is="Button" variant="primary" icon="check" data-testid="ocal-use-defaults" @click="props.change({})">Use the defaults</component>
    </ConfigStart>

    <ConfigSection title="Each person connects their own calendar" about="Calendars, accounts and which fns are on are each person’s settings, not the hub’s." icon="users" testid="ocal-people">
      <div class="prose">
        <p>On the <strong>Outlook Calendar</strong> page in the menu, each person connects their Microsoft account (work and personal both, if they like), picks the calendars the chat reads and where new events go, and chooses which calendar fns are on and who else may use their connection.</p>
        <p>Every change to an event asks them first, on a card that says who Outlook will email.</p>
        <a v-if="connectPage !== undefined" class="link" :href="connectPage" data-testid="ocal-open-connect"><component :is="Icon" name="calendar" :size="14" />Open the Outlook Calendar page</a>
      </div>
    </ConfigSection>

    <ConfigSection title="Calendar sync" about="Each person may keep a copy of their calendars here, searched fast and by meaning, kept up to date in the background." icon="refresh" testid="ocal-sync">
      <ConfigSync
        :model-value="config.syncMaxMegabytes" :words="CALENDAR_SYNC_WORDS" :problem="at('syncMaxMegabytes')" testid="ocal-sync-part"
        @update:model-value="props.change(withSyncLimit(config, $event))"
      />
    </ConfigSection>

    <ConfigSection title="How people sign in to Microsoft" about="Chosen for the whole hub in Settings › Hub › Sign-in apps. What each way lets the calendar do:" icon="key" testid="ocal-sign-in">
      <div class="ways" data-testid="ocal-ways">
        <article v-for="way in SIGN_IN_WAYS" :key="way.key" class="way" :data-way="way.key">
          <h4 class="way-title">{{ way.title }}</h4>
          <p class="dim">{{ way.about }}</p>
          <ul class="may">
            <li v-for="line in way.may" :key="line"><component :is="Icon" name="check" :size="14" />{{ line }}</li>
          </ul>
        </article>
      </div>
      <div class="links">
        <a class="link" :href="SIGN_IN_APPS_HREF" data-testid="ocal-sign-in-apps"><component :is="Icon" name="settings" :size="14" />Open Settings › Hub › Sign-in apps</a>
        <a class="link" :href="SIGN_IN_GUIDE" target="_blank" rel="noopener" data-testid="ocal-guide"><component :is="Icon" name="book-open" :size="14" />Guide: the two ways to sign in<component :is="Icon" name="external" :size="12" /></a>
      </div>
    </ConfigSection>

    <ConfigSection
      title="Microsoft app for older connections"
      about="Only for calendars connected before the hub signed people in itself: they keep refreshing with the Entra app they were made with. Leave it empty otherwise. A new Microsoft app goes in Sign-in apps, not here."
      icon="shield" testid="ocal-old-app"
    >
      <template #status><component :is="Badge" :tone="hasApp ? 'accent' : 'neutral'" dot>{{ hasApp ? 'In use' : 'Not used' }}</component></template>
      <ConfigText
        :model-value="config.clientId ?? ''" label="Application (client) ID" help="From Entra › App registrations › your app › Overview." placeholder="0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b" mono
        :problem="at('clientId')" testid="ocal-client-id" @update:model-value="text('clientId', $event)"
      />
      <ConfigSecret
        :model-value="config.clientSecret" label="Client secret" help="The secret’s Value (not its ID), from Certificates & secrets. Sealed once saved, and never shown again."
        :problem="at('clientSecret')" testid="ocal-client-secret" @update:model-value="text('clientSecret', $event)"
      />
      <ConfigChoice v-model="tenant" label="Who may connect" help="It must match the account types the app allows." :options="TENANT_OPTIONS" look="select" testid="ocal-tenant" />
      <ConfigText
        v-if="tenant === 'directory'" :model-value="config.tenant ?? ''" label="Your organization’s directory" help="Its tenant ID, or a domain of it." placeholder="contoso.onmicrosoft.com" mono
        :problem="at('tenant')" testid="ocal-directory" @update:model-value="text('tenant', $event)"
      />
      <ConfigCheck
        :run="check" label="Check with Microsoft" success="Accepted" :disabled="!canCheck(config)" wait-for="Fill in the ID and secret to check them."
        about="Asks Microsoft whether it knows this app and its secret. Nothing is signed in." testid="ocal-check"
      />
    </ConfigSection>

    <ConfigAdvanced v-model:open="advancedOpen" summary="The old sign-in address, and the timeouts and retries set on the machine outlook-calendar runs on." testid="ocal-advanced">
      <ConfigText
        :model-value="config.hubUrl ?? ''" label="Old sign-in address" help="No longer needed: the hub signs people in at its own address. Clear it when it is set." type="url"
        placeholder="Leave empty" :problem="at('hubUrl')" testid="ocal-hub-url" @update:model-value="text('hubUrl', $event)"
      />
      <ConfigField label="On the machine" help="Timeouts, retries and how far lists look. Set where outlook-calendar runs (its environment), so read only here." stack testid="ocal-machine">
        <component :is="Facts" v-if="machine !== undefined" :facts="machineFacts(machine)" testid="ocal-machine-facts" />
        <component :is="Banner" v-else-if="machineProblem !== ''" tone="neutral">{{ machineProblem }}</component>
        <span v-else class="dim">Reading…</span>
      </ConfigField>
    </ConfigAdvanced>
  </ConfigPage>
</template>

<style scoped>
.prose { display: grid; gap: var(--space-2); }
.prose p { margin: 0; }
.dim { margin: 0; color: var(--text-dim); font-size: var(--text-sm); }
.ways { display: grid; gap: var(--space-3); grid-template-columns: repeat(auto-fit, minmax(min(100%, 16rem), 1fr)); }
.way { display: grid; gap: var(--space-2); align-content: start; padding: var(--space-3); border: 1px solid var(--border); border-radius: var(--radius); background: var(--surface-2); }
.way-title { margin: 0; font-size: var(--text-sm); font-weight: var(--weight-strong); }
.may { display: grid; gap: var(--space-1); margin: 0; padding: 0; list-style: none; font-size: var(--text-sm); }
.may li { display: flex; align-items: flex-start; gap: var(--space-2); }
.may li > :first-child { flex: none; margin-top: 3px; color: var(--ok); }
.links { display: flex; flex-wrap: wrap; gap: var(--space-2) var(--space-4); }
.link { display: inline-flex; align-items: center; gap: var(--space-1); color: var(--accent); font-size: var(--text-sm); text-decoration: none; }
.link:hover { text-decoration: underline; }
</style>
