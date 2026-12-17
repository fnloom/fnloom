<script setup lang="ts">
/**
 * "Open in files" on a chat card about a file (an fs edit's or write's change, an fs read): opens the fs system's Files
 * page at that file on the machine the run used, with the lines it changed or read marked. Shown only when the hub
 * lists that page for this person (the fs system is there and they may use it); the page itself reads the file as the
 * person, under fs's own rules, so the link never shows more than opening the file there would. `shrink` draws it as
 * its icon alone on a phone, for a card's header.
 */
import { SystemName } from '@fnloom/core';
import { computed } from 'vue';
import { RouterLink } from 'vue-router';
import { useStoresIfAny } from '../../state/stores.ts';
import { UiIcon } from '../../ui/index.ts';
import { FILES_PAGE, filesPageLink, type FileSpot } from '../logic/file-code.ts';

const props = withDefaults(defineProps<FileSpot & { shrink?: boolean }>(), { instance: undefined, lines: undefined, shrink: false });

const stores = useStoresIfAny();
const offered = computed(() => stores?.pages.page(SystemName.parse(FILES_PAGE.system), FILES_PAGE.segment) !== undefined);
const href = computed(() => filesPageLink({ instance: props.instance, path: props.path, lines: props.lines }));
const name = computed(() => props.path.split(/[\\/]/).pop() ?? props.path);
</script>

<template>
  <RouterLink
    v-if="offered" class="open-in-files" :class="{ shrink }" :to="href" :title="`Open ${name} in Files`" :aria-label="`Open ${name} in Files`"
    data-testid="open-in-files" @click.stop
  >
    <UiIcon name="folder" :size="13" /><span class="label">Open in files</span>
  </RouterLink>
</template>

<style scoped>
.open-in-files {
  display: inline-flex; flex: none; align-items: center; gap: 4px; padding: 2px 0; border-radius: var(--radius-sm);
  color: var(--accent); font-size: var(--text-xs); text-decoration: none; white-space: nowrap;
}
.open-in-files:hover { text-decoration: underline; }
.open-in-files:focus-visible { outline: none; box-shadow: var(--ring); }
/* on a phone, in a card's header: the icon alone, as big as a finger */
@media (max-width: 559.98px) {
  .open-in-files.shrink { justify-content: center; min-width: 36px; min-height: 36px; padding: 0; }
  .open-in-files.shrink .label { display: none; }
}
</style>
