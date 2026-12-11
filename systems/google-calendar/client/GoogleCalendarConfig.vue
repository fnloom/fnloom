<script setup lang="ts">
/**
 * google-calendar's config page, drawn with the SDK's config kit. Most of a calendar's setup is each person's own (they
 * connect their Google account and pick their calendars on the Calendar page), so the page says that first, then how
 * people sign in (through fnloom.com, or the hub's own Google app in Settings › Hub › Sign-in apps) and what each way
 * may do, then the one thing this config holds: the Google app older connections were made with, checked with Google.
 * Under Advanced: the old sign-in address, and the tunables set on the machine the system runs on (read only).
 */
import { machineFacts, type MachineSettingsValue } from '@fnloom/calendar-kit/config';
import { OWN_GOOGLE_APP_GUIDE } from '@fnloom/core';
import type { ConfigViewOf } from '@fnloom/sdk';
import { ConfigAdvanced, ConfigCheck, ConfigField, ConfigPage, ConfigSecret, ConfigSection, ConfigStart, ConfigSync, ConfigText } from '@fnloom/sdk/client-ui';
import { problemAt, problemsByPath, useConfigParts, type CheckOutcome, type ConfigProblems } from '@fnloom/sdk/client-ui/state';
import { APP_PARTS } from '@fnloom/sdk';
import { computed, inject, onMounted, ref, watch } from 'vue';
import { CALENDAR_SYNC_WORDS, type googleCalendar } from '../shared/index.ts';
import { canCheck, EMPTY_CONFIG, googleOutcome, googleProblems, SIGN_IN_APPS_HREF, SIGN_IN_WAYS, withSyncLimit, withText, type GoogleCalendarConfig } from './config.ts';

const props = defineProps<ConfigViewOf<typeof googleCalendar>>();
const { Button, Badge, Banner, Icon, Facts } = useConfigParts();

// the system's own page in the menu, where each person connects (absent outside the app)
const connectPage = inject(APP_PARTS, undefined)?.href({ connect: 'google-calendar' });

const config = computed((): GoogleCalendarConfig => props.config ?? EMPTY_CONFIG);
const first = computed(() => props.config === undefined);
function text(key: 'clientId' | 'clientSecret' | 'hubUrl', value: string | undefined): void {
  props.change(withText(config.value, key, value));
}

// ── problems: ours in words; a field shows the type's where we say nothing ──
const typed = ref<ConfigProblems>({});
watch(config, async (value) => { typed.value = problemsByPath(await props.validate(value)); }, { immediate: true });
const own = computed(() => googleProblems(config.value));
const at = (path: string): string => problemAt(own.value, path) || problemAt(typed.value, path);

// ── the older connections' app, checked with Google ──
const hasApp = computed(() => (config.value.clientId ?? '') !== '' || (config.value.clientSecret ?? '') !== '');
const check = async (): Promise<CheckOutcome> => {
  const answer = await props.system.send.check_client({ clientId: config.value.clientId ?? '', clientSecret: config.value.clientSecret ?? '' }).result;
  return googleOutcome(answer);
};

// ── the machine's tunables, read when the page opens ──
const machine = ref<MachineSettingsValue | undefined>();
const machineProblem = ref('');
onMounted(async () => {
  try { machine.value = await props.system.send.machine({}).result; } catch { machineProblem.value = 'google-calendar isn’t connected, so the machine’s settings can’t be read now.'; }
});
const advancedOpen = ref(config.value.hubUrl !== undefined);
</script>

<template>
  <ConfigPage :problems="own" recommend="check how people sign in to Google" testid="google-calendar-config">
    <ConfigStart
      v-if="first" icon="calendar" title="Start here: there’s usually nothing to set"
      body="Google Calendar is set up by each person, not here: they connect their own Google account and pick their calendars on the Calendar page."
      :steps="['Save to switch the calendar on with the defaults.', 'Choose how people sign in to Google in Settings › Hub › Sign-in apps (through fnloom.com works as it is).', 'Each person opens Calendar in the menu and connects their account.']"
    >
      <component :is="Button" variant="primary" icon="check" data-testid="gcal-use-defaults" @click="props.change({})">Use the defaults</component>
    </ConfigStart>

    <ConfigSection title="Each person connects their own calendar" about="Calendars, accounts and which fns are on are each person’s settings, not the hub’s." icon="users" testid="gcal-people">
      <div class="prose">
        <p>On the <strong>Calendar</strong> page in the menu, each person connects their Google account (work and personal both, if they like), picks the calendars the chat reads and where new events go, and chooses which calendar fns are on and who else may use their connection.</p>
        <p>Every change to an event asks them first, on a card that says who Google will email.</p>
        <a v-if="connectPage !== undefined" class="link" :href="connectPage" data-testid="gcal-open-connect"><component :is="Icon" name="calendar" :size="14" />Open the Calendar page</a>
      </div>
    </ConfigSection>

    <ConfigSection title="Calendar sync" about="Each person may keep a copy of their calendars here, searched fast and by meaning, kept up to date in the background." icon="refresh" testid="gcal-sync">
      <ConfigSync
        :model-value="config.syncMaxMegabytes" :words="CALENDAR_SYNC_WORDS" :problem="at('syncMaxMegabytes')" testid="gcal-sync-part"
        @update:model-value="props.change(withSyncLimit(config, $event))"
      />
    </ConfigSection>

    <ConfigSection title="How people sign in to Google" about="Chosen for the whole hub in Settings › Hub › Sign-in apps. What each way lets the calendar do:" icon="key" testid="gcal-sign-in">
      <div class="ways" data-testid="gcal-ways">
        <article v-for="way in SIGN_IN_WAYS" :key="way.key" class="way" :data-way="way.key">
          <h4 class="way-title">{{ way.title }}</h4>
          <p class="dim">{{ way.about }}</p>
          <ul class="may">
            <li v-for="line in way.may" :key="line"><component :is="Icon" name="check" :size="14" />{{ line }}</li>
          </ul>
        </article>
      </div>
      <div class="links">
        <a class="link" :href="SIGN_IN_APPS_HREF" data-testid="gcal-sign-in-apps"><component :is="Icon" name="settings" :size="14" />Open Settings › Hub › Sign-in apps</a>
        <a class="link" :href="OWN_GOOGLE_APP_GUIDE" target="_blank" rel="noopener" data-testid="gcal-guide"><component :is="Icon" name="book-open" :size="14" />Guide: use your own Google app<component :is="Icon" name="external" :size="12" /></a>
      </div>
    </ConfigSection>

    <ConfigSection
      title="Google app for older connections"
      about="Only for calendars connected before the hub signed people in itself: they keep refreshing with the Google app they were made with. Leave it empty otherwise. A new Google app goes in Sign-in apps, not here."
      icon="shield" testid="gcal-old-app"
    >
      <template #status><component :is="Badge" :tone="hasApp ? 'accent' : 'neutral'" dot>{{ hasApp ? 'In use' : 'Not used' }}</component></template>
      <ConfigText
        :model-value="config.clientId ?? ''" label="Client ID" help="From Google Cloud › Google Auth Platform › Clients." placeholder="1234567890-abc.apps.googleusercontent.com" mono
        :problem="at('clientId')" testid="gcal-client-id" @update:model-value="text('clientId', $event)"
      />
      <ConfigSecret
        :model-value="config.clientSecret" label="Client secret" help="Starts with GOCSPX-. Sealed once saved, and never shown again." :problem="at('clientSecret')"
        testid="gcal-client-secret" @update:model-value="text('clientSecret', $event)"
      />
      <ConfigCheck
        :run="check" label="Check with Google" success="Accepted" :disabled="!canCheck(config)" wait-for="Fill in both to check them."
        about="Asks Google whether it knows this app and its secret. Nothing is signed in." testid="gcal-check"
      />
    </ConfigSection>

    <ConfigAdvanced v-model:open="advancedOpen" summary="The old sign-in address, and the timeouts and retries set on the machine google-calendar runs on." testid="gcal-advanced">
      <ConfigText
        :model-value="config.hubUrl ?? ''" label="Old sign-in address" help="No longer needed: the hub signs people in at its own address. Clear it when it is set." type="url"
        placeholder="Leave empty" :problem="at('hubUrl')" testid="gcal-hub-url" @update:model-value="text('hubUrl', $event)"
      />
      <ConfigField label="On the machine" help="Timeouts, retries and how far lists look. Set where google-calendar runs (its environment), so read only here." stack testid="gcal-machine">
        <component :is="Facts" v-if="machine !== undefined" :facts="machineFacts(machine)" testid="gcal-machine-facts" />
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
