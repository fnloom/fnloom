<script setup lang="ts">
/**
 * A syncing system's sync as a config row (`syncFns`, `@fnloom/sdk/sync`): what each person's sync does by default, in
 * words from the system's `SyncWords` (off until they turn it on, how often, how far back and ahead, what it keeps),
 * and the one thing an admin sets here, the most room one person's copy may take (`v-model`: the config's
 * `syncMaxMegabytes`, in MB; undefined for no limit).
 */
import { computed } from 'vue';
// the package's own name, so a system's client build reads the chat's shared copy (its gin types are the chat's)
import { SYNC_DEFAULT_EVERY, type SyncWords } from '@fnloom/sdk/sync';
import type { ConfigUnit } from './config-kit.ts';
import { useConfigParts } from './config-parts.ts';
import ConfigNumber from './ConfigNumber.vue';

const props = withDefaults(defineProps<{ words: SyncWords; problem?: string; testid?: string }>(), { problem: '', testid: 'config-sync' });
const megabytes = defineModel<number | undefined>({ required: true });
const { Icon } = useConfigParts();

/** The cap is kept in MB, typed in MB or GB. */
const UNITS: readonly ConfigUnit[] = [{ value: 'MB', label: 'MB', factor: 1 }, { value: 'GB', label: 'GB', factor: 1024 }];

const days = (count: number): string => (count === 0 ? 'everything' : count % 365 === 0 ? `${String(count / 365)} ${count === 365 ? 'year' : 'years'}` : `${String(count)} days`);
const lines = computed((): readonly string[] => {
  const w = props.words;
  const reach = w.backDays === 0 ? `Copies every one of their ${w.items}` : `Copies the past ${days(w.backDays)} of ${w.items}`;
  const ahead = w.aheadDays === undefined ? '' : `, and ${days(w.aheadDays)} ahead`;
  return [
    `Off until each person turns it on for their own ${w.scopes}, on the ${w.service} page or by asking in the chat; turning it on asks them first.`,
    `${reach}${ahead}, then follows changes every ${String(SYNC_DEFAULT_EVERY)} minutes. Each person can choose otherwise.`,
    `Keeps ${w.keep.default === w.keep.options.at(-1) ? 'the most' : w.keep.default} of each one (${w.keep.options.join(', ')}): ${w.keep.docs.replace(/^[^:]*:\s*/u, '')}`,
    `The copy is each person's own ${w.record} records: only they search it, by words and by meaning.`,
  ];
});
</script>

<template>
  <div class="config-sync" :data-testid="testid">
    <ul class="facts" data-testid="config-sync-facts">
      <li v-for="line in lines" :key="line"><component :is="Icon" name="check" :size="14" /><span>{{ line }}</span></li>
    </ul>
    <ConfigNumber
      v-model="megabytes" label="Room for each person’s copy" :units="UNITS" unit="MB" :min="1" :problem="problem"
      help="Empty: no limit. At the limit a sync keeps following changes but copies no more." :testid="`${testid}-limit`"
    />
  </div>
</template>

<style scoped>
.config-sync { display: grid; gap: var(--space-3); min-width: 0; }
.facts { display: grid; gap: var(--space-1); margin: 0; padding: 0; list-style: none; color: var(--text-dim); font-size: var(--text-sm); }
.facts li { display: flex; gap: var(--space-2); align-items: flex-start; }
.facts li > :first-child { flex: none; margin-top: 3px; color: var(--ok); }
</style>
