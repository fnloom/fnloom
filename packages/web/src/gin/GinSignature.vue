<script setup lang="ts">
/**
 * A fn's signature (`name(args) → returns`, as the hub writes it), the one way the app shows one: its args as a list
 * (name, type chip, "optional", the description underneath; nested objs fold) and what it returns, with a
 * "Show as code" switch to the gin itself, laid out one arg per line with each doc comment above its arg and coloured
 * by token. Nested objs start folded on a phone. The switch is remembered on this device. A signature it can't read
 * shows as coloured code.
 */
import { computed, reactive, ref, watch } from 'vue';
import { COMPACT_QUERY } from '../state/layout.ts';
import { UiIcon } from '../ui/index.ts';
import { useMediaQuery } from '../ui/overlay.ts';
import SignatureBlocks from './components/SignatureBlocks.vue';
import SignatureFields from './components/SignatureFields.vue';
import SignatureTokens from './components/SignatureTokens.vue';
import { fieldsOf, highlight, layoutSignature, parseSignature, typeTokens, type SigFold } from './logic/signature.ts';

const props = defineProps<{ signature: string }>();

/** Where the "Show as code" choice is kept on this device. */
const CODE_KEY = 'fnloom.signature.code';

const phone = useMediaQuery(COMPACT_QUERY);
const parsed = computed(() => parseSignature(props.signature));
const blocks = computed(() => (parsed.value === undefined ? [] : layoutSignature(parsed.value)));
const raw = computed(() => highlight(props.signature));
const returnFields = computed(() => (parsed.value?.returns === undefined ? undefined : fieldsOf(parsed.value.returns)));

function stored(): boolean {
  try { return globalThis.localStorage.getItem(CODE_KEY) === 'true'; } catch { return false; }
}
const asCode = ref(stored());
watch(asCode, (on) => { try { globalThis.localStorage.setItem(CODE_KEY, on ? 'true' : 'false'); } catch { /* private mode: kept for this page only */ } });

/** Folds the person opened or closed, by id; the rest start open, except nested objs on a phone. */
const chosen = reactive(new Map<string, boolean>());
watch(() => props.signature, () => { chosen.clear(); });
const isOpen = (id: string, depth: number): boolean => chosen.get(id) ?? !(phone.value && depth >= 1);
const toggle = (id: string, depth: number): void => { chosen.set(id, !isOpen(id, depth)); };
// what it returns starts open; an obj inside it folds like any other nested one
const foldDepth = (fold: SigFold): number => (fold.id === '→' ? 0 : fold.depth + 1);
const isFoldOpen = (fold: SigFold): boolean => isOpen(fold.id, foldDepth(fold));
const toggleFold = (fold: SigFold): void => { toggle(fold.id, foldDepth(fold)); };
</script>

<template>
  <section class="gin-signature" data-testid="fn-signature" :data-view="parsed && !asCode ? 'list' : 'code'">
    <header class="bar">
      <span class="label">{{ parsed && !asCode ? 'Args' : 'Signature' }}</span>
      <button
        v-if="parsed" type="button" class="switch" :aria-pressed="asCode ? 'true' : 'false'" data-testid="signature-as-code"
        @click="asCode = !asCode"
      >
        <UiIcon :name="asCode ? 'list' : 'braces'" :size="14" />{{ asCode ? 'Show as list' : 'Show as code' }}
      </button>
    </header>

    <template v-if="parsed && !asCode">
      <SignatureFields v-if="parsed.args.length > 0" :fields="parsed.args" :is-open="isOpen" @toggle="toggle" />
      <code v-else-if="parsed.argsType" class="chip"><SignatureTokens :segments="typeTokens(parsed.argsType)" /></code>
      <p v-else class="none">No args.</p>
      <template v-if="parsed.returns">
        <span class="label">Returns</span>
        <SignatureFields v-if="returnFields" :fields="returnFields" path="→" :depth="0" :is-open="isOpen" @toggle="toggle" />
        <code v-else class="chip"><SignatureTokens :segments="typeTokens(parsed.returns)" /></code>
      </template>
    </template>

    <div v-else-if="parsed" class="code" role="code" data-testid="signature-code">
      <SignatureBlocks :blocks="blocks" :is-open="isFoldOpen" @toggle="toggleFold" />
    </div>
    <div v-else class="code raw" role="code" data-testid="signature-code"><SignatureTokens :segments="raw" /></div>
  </section>
</template>

<style scoped>
.gin-signature { display: grid; gap: var(--space-2); min-width: 0; padding: var(--space-2) var(--space-3) var(--space-3); border: 1px solid var(--border); border-radius: var(--radius); background: var(--surface-2); }
.bar { display: flex; align-items: center; justify-content: space-between; gap: var(--space-2); min-width: 0; }
.label { color: var(--text-dim); font-size: var(--text-xs); font-weight: var(--weight-medium); text-transform: uppercase; letter-spacing: 0.04em; }
.switch {
  display: inline-flex; align-items: center; gap: var(--space-1); min-height: 28px; padding: 0 var(--space-2); border: 1px solid var(--border);
  border-radius: var(--radius-full); background: var(--surface); color: var(--text-dim); font-size: var(--text-xs); cursor: pointer;
}
.switch:hover { color: var(--text); }
.switch:focus-visible { outline: none; box-shadow: var(--ring); }
.chip { justify-self: start; max-width: 100%; padding: 1px 6px; border-radius: var(--radius-sm); background: var(--code-bg); font: var(--text-xs)/1.5 var(--mono); overflow-wrap: anywhere; }
.none { margin: 0; color: var(--text-faint); font-size: var(--text-sm); }
.code {
  min-width: 0; overflow-x: auto; padding: var(--space-2) var(--space-2) var(--space-2) calc(var(--space-2) + 2ch); border-radius: var(--radius-sm);
  background: var(--code-bg); font: var(--text-sm)/1.55 var(--mono);
}
.code.raw { padding-left: var(--space-2); white-space: pre-wrap; overflow-wrap: anywhere; }
</style>
