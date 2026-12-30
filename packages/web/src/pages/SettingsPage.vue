<script setup lang="ts">
/**
 * Settings, one URL per section: how the app looks on this device, installing it (and using it on a phone),
 * notifications on this device (web push), and the signed-in account (its password and signed-in devices too); admins also get the hub's own settings. Each
 * section says where its settings apply. A page that isn't secure (http on another device) can't install the app
 * or turn on notifications, and the sections that need it say so. Extensions add sections after these (each its own
 * URL, `/settings/<id>`), and components at the end of Hub and Account (the `settings.hub` and `settings.account` slots).
 */
import { computed, onMounted, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import AppPage from '../app/AppPage.vue';
import { links, SettingsSection } from '../app/routes.ts';
import ExtensionSlot from '../extensions/ExtensionSlot.vue';
import ProList from '../pro/ProList.vue';
import { useCapabilities, useExtensions } from '../extensions/inject.ts';
import { inlineComponent } from '../extensions/registry.ts';
import { useSignOut } from '../app/signOut.ts';
import { useParamChoice } from '../app/url.ts';
import { useStores } from '../state/stores.ts';
import type { PushState } from '../state/push.ts';
import HubNameCard from '../components/HubNameCard.vue';
import UpdatesSection from '../updates/UpdatesSection.vue';
import ConnectionsSettings from '../connect/ConnectionsSettings.vue';
import WebhooksSettings from '../components/events/WebhooksSettings.vue';
import LicenseSection from '../license/LicenseSection.vue';
import SignInLimitsCards from '../admin/components/SignInLimitsCards.vue';
import SignInAppsCard from '../admin/components/SignInAppsCard.vue';
import ChatSuggestionsCard from '../admin/components/ChatSuggestionsCard.vue';
import ModelWaitCard from '../admin/components/ModelWaitCard.vue';
import NotifyMeSettingsCard from '../admin/components/NotifyMeSettingsCard.vue';
import ChatNoticesCard from '../components/ChatNoticesCard.vue';
import ChatTransferCard from '../components/ChatTransferCard.vue';
import ThemePicker from '../components/ThemePicker.vue';
import InstallCard from '../components/InstallCard.vue';
import PhoneCard from '../components/PhoneCard.vue';
import CompactionSettingsForm from '../chat/components/CompactionSettingsForm.vue';
import { CHAT_DETAILS, CHAT_DETAIL_WORDS, LOCKED_NOTE, type ChatDetail, type CompactionSettings } from '@fnloom/core';
import { UiAvatar, UiBadge, UiBanner, UiButton, UiCard, UiSelect, UiSwitch, UiTabs, relativeTime, type TabItem } from '../ui/index.ts';
import { CONNECTION_SHOW_CHOICES, type ConnectionShow } from '../state/connection.ts';
import { useNow } from '../ui/now.ts';
import RequestWarningCard from '../components/spending/RequestWarningCard.vue';
import SpendingVisibilityCard from '../components/spending/SpendingVisibilityCard.vue';
import ModelVisibilityCard from '../components/ModelVisibilityCard.vue';
import MySpendingCard from '../components/spending/MySpendingCard.vue';
import ChatGPTPlanCard from '../components/ChatGPTPlanCard.vue';
import TimeZoneCard from '../components/TimeZoneCard.vue';
import PasswordCard from '../components/PasswordCard.vue';
import SignedInDevicesCard from '../components/SignedInDevicesCard.vue';
import HubTimeZoneCard from '../components/HubTimeZoneCard.vue';

const { theme, layout, session, push, toasts, identity, account, outsideImages, install, https, chat, connection } = useStores();
const compaction = chat.compactionSettings;
const signOut = useSignOut();
const section = useParamChoice('section', SettingsSection, 'appearance');
const route = useRoute();
const router = useRouter();
const extensions = useExtensions();

const isAdmin = computed(() => session.user.value?.role === 'admin');
// a hub for one person has no groups, and its one password is simply the password
const capabilities = useCapabilities();
const groupsOn = capabilities.can('groups.manage');
const severalPeople = capabilities.can('people.manage');
/** The sections extensions add, each by its route's name (its tab's value). */
const added = computed(() => extensions.settingsSections(isAdmin.value).map((entry) => ({
  value: entry.routeName, label: entry.item.label, description: entry.item.description, component: inlineComponent(entry.item),
})));
/** The extension section open, when the route is one. */
const addedHere = computed(() => added.value.find((entry) => entry.value === route.name));
/** The tab open: one of the app's sections, or an extension's (by its route's name). */
const current = computed<string>({
  get: () => addedHere.value?.value ?? section.value,
  set: (value) => {
    const other = added.value.find((entry) => entry.value === value);
    const own = SettingsSection.safeParse(value);
    if (other !== undefined) { void router.push({ name: other.value }); } else if (own.success) {
      // from an extension's section the route has no section param to change, so go by link
      if (addedHere.value === undefined) { section.value = own.data; } else { void router.push(links.settings(own.data)); }
    }
  },
});
/** The sections; the hub's own settings are for admins. */
const tabs = computed<readonly TabItem<string>[]>(() => [
  { value: 'appearance', label: 'Appearance' },
  { value: 'app', label: 'App' },
  { value: 'notifications', label: 'Notifications' },
  { value: 'account', label: 'Account' },
  { value: 'connections', label: 'Connections' },
  ...(isAdmin.value ? [{ value: 'hub' as const, label: 'Hub' }, { value: 'updates' as const, label: 'Updates' }, { value: 'license' as const, label: 'License' }] : []),
  ...added.value.map((entry) => ({ value: entry.value, label: entry.label })),
]);
/** An extension's section by its tab's value. */
const addedAt = (value: string) => added.value.find((entry) => entry.value === value);

/** Where each section's settings apply. */
const WHERE = {
  appearance: 'These apply on this device.',
  app: 'Install the app on this device, or use it on your phone.',
  notifications: 'Notifications on this device, and which chats may notify you.',
  account: 'Your account on this hub.',
  connections: 'The accounts you connected (Google, Microsoft…) and your webhooks. Only you see them.',
  hub: 'These apply to everyone on this hub.',
  updates: 'New versions of fnloom: what changed, checking they work here, and installing them.',
  license: 'The license on this hub, and installing what it comes with.',
} as const satisfies Record<SettingsSection, string>;

/** What a page that isn't secure can't do. */
const INSECURE = 'This page isn’t on a secure address, so the app can’t be installed here and notifications can’t be turned on. Open the hub’s secure address (https) instead: Settings › App shows how.';

/** What the admin's https switch says, by where the certificate comes from. */
const HTTPS_TEXT = {
  own: 'Other devices can open the hub at https on the same port, once they trust the hub’s own certificate (Settings › App shows how). Needed to install the app and get notifications on a phone. http keeps working.',
  files: 'Other devices can open the hub at https on the same port, with the certificate this hub was started with. http keeps working.',
} as const;

/** What the push card says for each state. */
const PUSH_TEXT = {
  unsupported: "This browser can't show notifications from the hub here. They need a secure page (https or localhost).",
  off: 'Get a notification when something needs you while the app is closed.',
  on: 'This device gets a notification when something needs you.',
  blocked: 'Notifications are blocked for this site. Allow them in the browser’s site settings, then turn them on here.',
} as const satisfies Record<PushState, string>;

const collapsed = computed({ get: () => layout.collapsed, set: (value: boolean) => { layout.collapsed = value; } });
const connectionShow = computed({ get: () => connection.show.value, set: (value: ConnectionShow) => { connection.show.value = value; } });
/** How much of an answer's work shows (Detail), the person's on every device; their admin may have locked it. */
const detail = computed({ get: () => chat.viewPrefs.detail, set: (value: ChatDetail) => { void chat.viewPrefs.setDetail(value); } });
const DETAILS = CHAT_DETAILS.map((value) => ({ value, label: CHAT_DETAIL_WORDS[value].label }));
const detailLocked = computed(() => chat.viewPrefs.setting('detail').locked);
const user = session.user;
const pushOn = computed({
  get: () => push.state.value === 'on',
  set: (on: boolean) => { void (on ? push.enable().then((ok) => { if (ok) { toasts.ok('Notifications on'); } }) : push.disable()); },
});

const now = useNow(60_000);
/** How you sign in and your groups, from the hub. */
const mine = computed(() => account.view.value.value);

onMounted(() => { void push.check(); });
watch(section, (current) => {
  if (current === 'account') { void account.load(); void compaction.loadMine(); }
  if (current === 'hub') { void compaction.loadHub(); }
  if (current === 'app' || current === 'hub') { void https.load(); }
}, { immediate: true });

/** Whether this page is secure (https, or this computer): installing and notifications need it. */
const secure = install.secure;

/** The admin's switch: https on the hub's port. */
const httpsOn = computed({
  get: () => https.view.value?.on ?? false,
  set: (on: boolean) => { void https.set(on).then((outcome) => { if (outcome.ok) { toasts.ok(on ? 'Secure address on' : 'Secure address off'); } }); },
});

async function installApp(): Promise<void> {
  if (await install.install() === 'accepted') { toasts.ok('Installed'); }
}

/** The admin's switch: outside images load at once (`always`) or wait for a click (`ask`, the default). */
const loadOutside = computed({
  get: () => outsideImages.value.value === 'always',
  set: (on: boolean) => { void outsideImages.set(on ? 'always' : 'ask').then((outcome) => { if (outcome.ok) { toasts.ok('Saved'); } }); },
});

/** Save your own compaction settings. */
async function saveMine(value: CompactionSettings | null): Promise<void> {
  if ((await compaction.setMine(value)).ok) { toasts.ok('Saved'); }
}

/** Save the hub's compaction settings (admins). */
async function saveHub(value: CompactionSettings | null): Promise<void> {
  if ((await compaction.setHub(value)).ok) { toasts.ok('Saved'); }
}

async function rename(name: string | null): Promise<void> {
  const outcome = await identity.rename(name);
  if (outcome.ok) { toasts.ok(name === null ? 'Back to the default name' : 'Hub name saved'); }
}
</script>

<template>
  <AppPage title="Settings" :description="addedHere?.description ?? WHERE[section]">
    <UiTabs v-model="current" :tabs="tabs" label="Settings sections" look="pills">
      <template #default="{ value }">
        <div v-if="addedAt(value)" class="stack" :data-testid="`settings-section-${value}`">
          <component :is="addedAt(value)?.component" />
        </div>
        <div v-else-if="value === 'appearance'" class="stack">
          <UiCard title="Theme" subtitle="Follow your device, or pick one.">
            <ThemePicker v-model="theme.choice.value" />
          </UiCard>
          <UiCard title="Layout">
            <UiSwitch v-model="collapsed" label="Compact sidebar" description="Show only icons in the sidebar on wide screens." />
          </UiCard>
          <UiCard title="Connection" subtitle="When a banner says the hub can't be reached on this device. A drop while this page is hidden never shows.">
            <UiSelect v-model="connectionShow" :options="CONNECTION_SHOW_CHOICES" label="Show connection status" data-testid="connection-show" />
          </UiCard>
          <UiCard v-if="!chat.viewPrefs.setting('detail').hidden" title="Chat" :subtitle="`${CHAT_DETAIL_WORDS[detail].about} On all your devices.`">
            <UiSelect v-model="detail" :options="DETAILS" label="Detail" :disabled="detailLocked" data-testid="detail-select" />
            <p v-if="detailLocked" class="dim note">{{ LOCKED_NOTE }}</p>
          </UiCard>
        </div>
        <div v-else-if="value === 'app'" class="stack">
          <UiBanner v-if="!secure" tone="warn" icon="shield" data-testid="insecure-banner">{{ INSECURE }}</UiBanner>
          <InstallCard :state="install.state.value" :name="identity.name.value" @install="installApp" />
          <PhoneCard
            :view="https.view.value" :authority="https.authority.value" :loading="https.loading.busy.value" :problem="https.loading.problem.value"
            :can-sign-in="isAdmin" :sign-in="https.phoneSignIn.value" :signing-in="https.signingIn.busy.value" :sign-in-problem="https.signingIn.problem.value"
            @make-sign-in="https.makePhoneSignIn()" @drop-sign-in="https.dropPhoneSignIn()"
          />
        </div>
        <div v-else-if="value === 'notifications'" class="stack">
          <UiBanner v-if="!secure" tone="warn" icon="shield">{{ INSECURE }}</UiBanner>
          <UiCard title="Notifications" data-testid="push-card">
            <UiSwitch
              v-model="pushOn" label="Notify this device" :description="PUSH_TEXT[push.state.value]"
              :disabled="push.busy.value || push.state.value === 'unsupported' || push.state.value === 'blocked'" data-testid="push-switch"
            />
            <UiBanner v-if="push.problem.value !== ''" tone="danger">{{ push.problem.value }}</UiBanner>
          </UiCard>
          <ChatNoticesCard />
        </div>
        <div v-else-if="value === 'connections'" class="column">
          <ConnectionsSettings />
          <WebhooksSettings />
        </div>
        <UpdatesSection v-else-if="value === 'updates' && isAdmin" />
        <LicenseSection v-else-if="value === 'license' && isAdmin" />
        <div v-else-if="value === 'hub' && isAdmin" class="stack">
          <HubNameCard
            :name="identity.name.value" :source="identity.source.value" :busy="identity.saving.busy.value" :problem="identity.saving.problem.value" @save="rename"
          />
          <HubTimeZoneCard />
          <UiCard title="Secure address (https)" data-testid="https-card">
            <UiSwitch
              v-model="httpsOn" label="Answer on a secure address" :disabled="https.saving.busy.value || https.view.value === undefined" data-testid="https-switch"
              :description="https.view.value?.source === 'files' ? HTTPS_TEXT.files : HTTPS_TEXT.own"
            />
            <UiBanner v-if="!secure" tone="warn" icon="shield">{{ INSECURE }}</UiBanner>
            <UiBanner v-if="https.saving.problem.value !== ''" tone="danger">{{ https.saving.problem.value }}</UiBanner>
          </UiCard>
          <UiCard title="Images in chats" data-testid="outside-images-card">
            <UiSwitch
              v-model="loadOutside" label="Load outside images" :disabled="outsideImages.saving.busy.value" data-testid="outside-images-switch"
              description="Show images from other sites at once. Off: each one waits for a click, so a message can't send data out just by being read."
            />
            <UiBanner v-if="outsideImages.saving.problem.value !== ''" tone="danger">{{ outsideImages.saving.problem.value }}</UiBanner>
          </UiCard>
          <SpendingVisibilityCard />
          <RequestWarningCard />
          <ModelVisibilityCard />
          <ChatSuggestionsCard />
          <ModelWaitCard />
          <NotifyMeSettingsCard />
          <UiCard title="Chat compaction" subtitle="When a chat nears its model's window, the model summarizes it and reads that in place of the earlier messages. A person's own settings and a chat's own win over these." data-testid="hub-compaction-card">
            <CompactionSettingsForm
              :value="compaction.hub.value?.value" :resolved="compaction.hub.value?.defaults" :busy="compaction.savingHub.busy.value" :problem="compaction.savingHub.problem.value"
              clear-label="Use the hub's defaults" testid="hub-compaction" @save="saveHub"
            />
            <p class="dim note">Blank fields use the hub's defaults, shown under each.</p>
          </UiCard>
          <SignInLimitsCards />
          <SignInAppsCard />
          <ExtensionSlot name="settings.hub" />
          <ProList />
        </div>
        <div v-else class="stack">
          <UiCard v-if="user" title="Account">
            <div class="account">
              <UiAvatar :name="user.name" :size="48" />
              <div class="who">
                <p class="name">{{ user.name }}</p>
                <p class="email">{{ user.email }}</p>
              </div>
              <UiBadge :tone="user.role === 'admin' ? 'accent' : 'neutral'">{{ user.role === 'admin' ? 'Admin' : 'Member' }}</UiBadge>
            </div>
            <dl v-if="mine" class="facts" data-testid="account-facts">
              <dt>Signs in with</dt>
              <dd>
                <span v-if="mine.identities.length === 0 && !mine.password" class="dim">Nothing yet</span>
                <span v-for="way in mine.identities" :key="way.provider" class="way">
                  {{ way.label }}<span class="dim"> · last {{ relativeTime(way.lastSignInAt, now) }}</span>
                </span>
                <span v-if="mine.password" class="way">{{ mine.breakGlass && severalPeople ? 'Break-glass password' : 'Password' }}</span>
              </dd>
              <template v-if="groupsOn">
                <dt>Groups</dt>
                <dd>
                  <span v-if="mine.groups.length === 0" class="dim">None</span>
                  <UiBadge v-for="group in mine.groups" :key="group.id" :title="group.synced ? 'From your sign-in provider' : 'Set by an admin'">{{ group.name }}</UiBadge>
                </dd>
              </template>
            </dl>
            <p v-if="groupsOn && mine && mine.groups.some((g) => g.synced)" class="dim note">Groups from your sign-in provider update each time you sign in.</p>
            <template #footer>
              <UiButton icon="log-out" variant="danger" data-testid="sign-out" @click="signOut">Sign out</UiButton>
            </template>
          </UiCard>
          <PasswordCard v-if="mine?.password" />
          <SignedInDevicesCard />
          <UiCard title="Setup guide" subtitle="fnloom one part at a time: what each is, where your hub stands, and what to do next. Run it again any time; the tours explain each part." data-testid="setup-guide-card">
            <template #footer>
              <RouterLink :to="links.setupGuide()" class="guide-link" data-testid="setup-guide-open">Open the Setup guide</RouterLink>
              <RouterLink :to="links.guides()" class="guide-link">Every guide and tour</RouterLink>
            </template>
          </UiCard>
          <ChatGPTPlanCard />
          <TimeZoneCard />
          <UiCard title="Chat compaction" subtitle="When your chats near their model's window, the model summarizes them and reads that in place of the earlier messages. A chat's own settings win over these." data-testid="my-compaction-card">
            <CompactionSettingsForm
              :value="compaction.mine.value?.value" :resolved="compaction.mine.value?.resolved" :busy="compaction.savingMine.busy.value" :problem="compaction.savingMine.problem.value"
              clear-label="Use the hub's" testid="my-compaction" @save="saveMine"
            />
          </UiCard>
          <MySpendingCard />
          <ChatTransferCard />
          <ExtensionSlot name="settings.account" />
        </div>
      </template>
    </UiTabs>
  </AppPage>
</template>

<style scoped>
/* the page takes the whole width: cards sit side by side once there is room for two at a readable width, and a
   banner spans the row */
.column { display: grid; gap: var(--space-4); }
.stack { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(100%, 34rem), 1fr)); align-items: start; gap: var(--space-4); }
.stack > :deep(.ui-banner) { grid-column: 1 / -1; }
.account { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-4); }
.who { flex: 1; min-width: 0; }
.name { margin: 0; font-weight: var(--weight-strong); }
.email { margin: 0; color: var(--text-dim); overflow-wrap: anywhere; }
.facts { display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: var(--space-2) var(--space-4); margin: var(--space-4) 0 0; font-size: var(--text-sm); }
.facts dt { color: var(--text-dim); }
.facts dd { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-1) var(--space-3); min-width: 0; margin: 0; }
.way { overflow-wrap: anywhere; }
.guide-link { margin-right: var(--space-4); color: var(--accent); font-size: var(--text-sm); text-decoration: none; }
.guide-link:hover { text-decoration: underline; }
.dim { color: var(--text-dim); }
.note { margin: var(--space-2) 0 0; font-size: var(--text-xs); }
@media (max-width: 420px) { .facts { grid-template-columns: minmax(0, 1fr); } .facts dt { margin-top: var(--space-1); } }
</style>
