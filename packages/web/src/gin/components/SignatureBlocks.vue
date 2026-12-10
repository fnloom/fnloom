<script setup lang="ts">
/**
 * Laid-out signature code (`layoutSignature`): each line at its depth with a hanging indent, so a long comment or line
 * wraps under itself; each `type{options}` kept whole (it never breaks in the middle). A fold (a nested obj) has a
 * chevron to open or close it; closed, it reads `limits?: obj{ … 3 fields }`.
 */
import { UiIcon } from '../../ui/index.ts';
import type { CodeBlock, SigFold } from '../logic/signature.ts';
import SignatureTokens from './SignatureTokens.vue';

defineOptions({ name: 'SignatureBlocks' });

defineProps<{
  blocks: readonly CodeBlock[];
  /** Whether a fold is open. */
  isOpen: (fold: SigFold) => boolean;
}>();
const emit = defineEmits<{ toggle: [fold: SigFold] }>();
</script>

<template>
  <template v-for="(block, i) in blocks" :key="i">
    <div v-if="block.kind === 'line'" class="line" :style="{ '--depth': block.depth }"><SignatureTokens :segments="block.segments" /></div>
    <template v-else>
      <div class="line" :style="{ '--depth': block.depth }" :data-fold="block.id" :data-open="isOpen(block) ? 'true' : 'false'">
        <button
          type="button" class="fold" :aria-expanded="isOpen(block) ? 'true' : 'false'" :aria-label="`${isOpen(block) ? 'Fold' : 'Unfold'} ${block.id === '→' ? 'what it returns' : block.id}`"
          data-testid="signature-fold" @click="emit('toggle', block)"
        >
          <UiIcon :name="isOpen(block) ? 'chevron-down' : 'chevron-right'" :size="12" />
        </button>
        <SignatureTokens :segments="block.head" />
        <template v-if="!isOpen(block)">
          <button type="button" class="folded" @click="emit('toggle', block)">… {{ block.count }} {{ block.count === 1 ? 'field' : 'fields' }}</button>
          <SignatureTokens :segments="block.tail" />
        </template>
      </div>
      <template v-if="isOpen(block)">
        <SignatureBlocks :blocks="block.body" :is-open="isOpen" @toggle="emit('toggle', $event)" />
        <div class="line" :style="{ '--depth': block.depth }"><SignatureTokens :segments="block.tail" /></div>
      </template>
    </template>
  </template>
</template>

<style scoped>
/* a hanging indent: the line starts at its depth, and what wraps sits two characters further in */
.line { position: relative; display: block; padding-left: calc(var(--depth) * 2ch + 2ch); text-indent: -2ch; white-space: pre-wrap; overflow-wrap: anywhere; }
.fold {
  position: absolute; left: calc(var(--depth) * 2ch - 2ch); top: 0.2em; display: inline-grid; place-items: center; width: 2ch; height: 1.2em; padding: 0;
  border: 0; border-radius: var(--radius-sm); background: transparent; color: var(--text-dim); text-indent: 0; cursor: pointer;
}
.fold:hover { background: var(--surface-2); color: var(--text); }
.fold:focus-visible, .folded:focus-visible { outline: none; box-shadow: var(--ring); }
.folded { margin: 0 0.5ch; padding: 0 0.5ch; border: 1px solid var(--border); border-radius: var(--radius-sm); background: var(--surface-2); color: var(--text-dim); font: inherit; text-indent: 0; cursor: pointer; }
</style>
