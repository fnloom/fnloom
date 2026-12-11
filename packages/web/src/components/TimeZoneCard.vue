<script setup lang="ts">
/**
 * Settings › Account: your time zone and how you read times. By default the hub follows your browser (the last one
 * you used: a laptop that travels moves you); set it by hand and browsers stop changing it. Schedules, background
 * work, "today" in spending and the chat agent's sense of now all use it.
 */
import { computed, ref, watch } from 'vue';
import { useStores } from '../state/stores.ts';
import { browserPlace } from '../chat/state/chat.ts';
import { UiBanner, UiButton, UiCard, UiSelect, UiSwitch } from '../ui/index.ts';

const { session, account, toasts } = useStores();
const user = computed(() => session.user.value);
const device = browserPlace();

/** Every zone the browser knows, with the person's and this browser's first. */
const zones = computed(() => {
  const known = typeof Intl.supportedValuesOf === 'function' ? Intl.supportedValuesOf('timeZone') : [];
  const first = [user.value?.timeZone, device.timeZone].filter((zone): zone is string => zone !== undefined && zone !== '');
  return [...new Set([...first, ...known])].map((zone) => ({ value: zone, label: zone.replaceAll('_', ' ') }));
});
const CYCLES = [{ value: 'auto', label: 'As my language does' }, { value: 'h12', label: '12-hour (3:00 PM)' }, { value: 'h23', label: '24-hour (15:00)' }] as const;
const WEEK = [
  { value: 'auto', label: 'As my language does' }, { value: '1', label: 'Monday' }, { value: '6', label: 'Saturday' }, { value: '7', label: 'Sunday' },
] as const;

const automatic = computed(() => user.value?.placeSource !== 'manual');
const zone = ref('');
const cycle = ref<'auto' | 'h12' | 'h23'>('auto');
const week = ref<'auto' | '1' | '6' | '7'>('auto');
/** A set first day of the week as the picker's choice: Monday, Saturday or Sunday; anything else follows the language. */
function weekChoice(start: number | undefined): 'auto' | '1' | '6' | '7' {
  return start === 1 ? '1' : start === 6 ? '6' : start === 7 ? '7' : 'auto';
}
watch(user, (now) => {
  zone.value = now?.timeZone ?? device.timeZone;
  cycle.value = now?.placeSource === 'manual' && now.hourCycle !== undefined ? now.hourCycle : 'auto';
  week.value = now?.placeSource === 'manual' ? weekChoice(now.weekStart) : 'auto';
}, { immediate: true });

const busy = ref(false);
/** The time now in the chosen zone, so the person sees what they picked. */
const sample = computed(() => {
  try {
    return new Intl.DateTimeFormat(undefined, {
      timeZone: zone.value, weekday: 'long', hour: 'numeric', minute: '2-digit', timeZoneName: 'short',
      ...(cycle.value === 'auto' ? {} : { hourCycle: cycle.value }),
    }).format(new Date());
  } catch {
    return '';
  }
});

async function follow(on: boolean): Promise<void> {
  busy.value = true;
  const ok = on ? await account.followDevice(device) : await account.setManual({ timeZone: zone.value });
  busy.value = false;
  if (ok) { toasts.ok(on ? 'Following this browser’s time zone' : 'Time zone set by hand'); }
}

async function save(): Promise<void> {
  busy.value = true;
  const ok = await account.setManual({
    timeZone: zone.value, ...(cycle.value === 'auto' ? {} : { hourCycle: cycle.value }), ...(week.value === 'auto' ? {} : { weekStart: Number(week.value) }),
  });
  busy.value = false;
  if (ok) { toasts.ok('Time zone saved'); }
}
</script>

<template>
  <UiCard title="Time zone" subtitle="Your schedules, background work, “today” in spending and the chat all use it." data-testid="time-zone-card">
    <div class="stack">
      <UiSwitch
        :model-value="automatic" :disabled="busy" label="Follow my browser"
        :description="`Uses the zone of the browser you last used (this one: ${device.timeZone.replaceAll('_', ' ')}).`"
        data-testid="time-zone-auto" @update:model-value="follow"
      />
      <p v-if="automatic" class="dim" data-testid="time-zone-now">Now: {{ (user?.timeZone ?? device.timeZone).replaceAll('_', ' ') }}</p>
      <template v-else>
        <UiSelect v-model="zone" :options="zones" label="Time zone" data-testid="time-zone-zone" />
        <UiSelect v-model="cycle" :options="CYCLES" label="Clock" data-testid="time-zone-cycle" />
        <UiSelect v-model="week" :options="WEEK" label="Week starts on" data-testid="time-zone-week" />
        <p v-if="sample !== ''" class="dim">{{ sample }}</p>
      </template>
      <UiBanner v-if="account.placeError.value" tone="danger">{{ account.placeError.value }}</UiBanner>
    </div>
    <template v-if="!automatic" #footer>
      <UiButton icon="check" :disabled="busy" data-testid="time-zone-save" @click="save">Save</UiButton>
    </template>
  </UiCard>
</template>

<style scoped>
.stack { display: flex; flex-direction: column; gap: var(--space-3); }
.dim { color: var(--text-dim); margin: 0; }
</style>
