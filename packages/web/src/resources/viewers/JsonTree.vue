<script setup lang="ts">
/**
 * A JSON (or JSON Lines) resource, read with the app's data viewer (`UiDataView`): a tree whose branches open and
 * close, large ones a page at a time, a search that narrows it to its matches, each row copying its path or its value,
 * and the JSON itself under Source. Text that isn't JSON says why and shows as text.
 */
import { UiDataView } from '../../ui/index.ts';

withDefaults(defineProps<{ text: string; lines?: boolean; compact?: boolean }>(), { lines: false, compact: false });
const emit = defineEmits<{ copied: [what: string] }>();
</script>

<template>
  <UiDataView
    :text="text" :lines="lines" :compact="compact" :searchable="!compact" :max-height="compact ? 220 : 720" label="JSON" place="resource" data-testid="json-view"
    @copied="emit('copied', $event)"
  />
</template>
