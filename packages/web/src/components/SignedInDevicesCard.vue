<script setup lang="ts">
/**
 * Settings › Account: the devices signed in to your account (browsers, phones you signed in with a link, the command
 * line), this one first marked, the others by when they were last seen. Sign out one you don't know or no longer use,
 * or every other one at once; it stops at once, and has to sign in again.
 */
import { computed, onMounted } from 'vue';
import type { SignedInDevice } from '@fnloom/core';
import { useStores } from '../state/stores.ts';
import { deviceWords } from '../state/devices.ts';
import { useNow } from '../ui/now.ts';
import { UiBadge, UiBanner, UiButton, UiCard, UiIcon, UiSkeleton, fullTime, relativeTime } from '../ui/index.ts';

const { account, toasts } = useStores();
const now = useNow(60_000);
onMounted(() => { void account.loadDevices(); });

/** This device first, then the others as the hub lists them (the last seen first). */
const devices = computed(() => {
  const listed = account.devices.value.value ?? [];
  return [...listed.filter((device) => device.current), ...listed.filter((device) => !device.current)].map((device) => ({ ...device, words: deviceWords(device.device) }));
});
const others = computed(() => devices.value.filter((device) => !device.current).length);

async function signOut(device: SignedInDevice & { words: { name: string } }): Promise<void> {
  if (await account.signOutDevice(device)) toasts.ok(`Signed out ${device.words.name}`);
}

async function signOutOthers(): Promise<void> {
  const ended = await account.signOutOthers();
  if (ended !== undefined) toasts.ok(ended === 1 ? 'Signed out 1 other device' : `Signed out ${String(ended)} other devices`);
}
</script>

<template>
  <UiCard title="Signed-in devices" subtitle="Where your account is signed in. Sign out any you don’t know or no longer use." data-testid="devices-card">
    <UiSkeleton v-if="account.devices.loading.value && devices.length === 0" :lines="3" />
    <ul v-else class="devices" data-testid="devices-list">
      <li v-for="device in devices" :key="device.id" class="device" :data-testid="device.current ? 'device-current' : 'device'">
        <UiIcon class="icon" :name="device.words.icon" :size="20" />
        <div class="what">
          <p class="name" :title="device.device">
            {{ device.words.name }}
            <UiBadge v-if="device.current" tone="accent">This device</UiBadge>
          </p>
          <p class="dim when">
            <span :title="fullTime(device.signedInAt)">Signed in {{ relativeTime(device.signedInAt, now) }}</span>
            <span v-if="device.current"> · active now</span>
            <span v-else :title="fullTime(device.lastSeenAt)"> · last seen {{ relativeTime(device.lastSeenAt, now) }}</span>
          </p>
        </div>
        <UiButton
          v-if="!device.current" size="sm" variant="ghost" icon="log-out" :disabled="account.signingOut.busy.value"
          :aria-label="`Sign out ${device.words.name}`" data-testid="device-sign-out" @click="signOut(device)"
        >
          Sign out
        </UiButton>
      </li>
    </ul>
    <p v-if="!account.devices.loading.value && others === 0 && devices.length > 0" class="dim note" data-testid="devices-alone">No other device is signed in.</p>
    <UiBanner v-if="account.devices.problem.value !== ''" tone="danger">{{ account.devices.problem.value }}</UiBanner>
    <UiBanner v-if="account.signingOut.problem.value !== ''" tone="danger" data-testid="devices-problem">{{ account.signingOut.problem.value }}</UiBanner>
    <template #footer>
      <UiButton icon="log-out" variant="danger" :disabled="others === 0" :loading="account.signingOut.busy.value" data-testid="devices-sign-out-others" @click="signOutOthers">
        Sign out all other devices
      </UiButton>
    </template>
  </UiCard>
</template>

<style scoped>
.devices { display: flex; flex-direction: column; gap: var(--space-3); margin: 0; padding: 0; list-style: none; }
.device { display: flex; align-items: center; gap: var(--space-3); min-width: 0; }
.icon { flex: none; color: var(--text-dim); }
.what { flex: 1; min-width: 0; }
.name { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); margin: 0; font-weight: var(--weight-strong); overflow-wrap: anywhere; }
.when { margin: 0; font-size: var(--text-sm); }
.dim { color: var(--text-dim); }
.note { margin: var(--space-3) 0 0; font-size: var(--text-xs); }
</style>
