<script setup lang="ts">
/**
 * Gin tokens coloured by role (comments dimmed; arg names, the `?` optional mark, types, option keys, strings and
 * numbers each their own colour). An atom (a whole `type{options}`) moves to the next line whole rather than breaking
 * in the middle; only one wider than the line itself breaks, between its options, and then under itself. The comma
 * after an atom stays with it.
 */
import { computed } from 'vue';
import type { SigSegment, SigToken } from '../logic/signature.ts';

const props = defineProps<{ segments: readonly SigSegment[] }>();

/** A piece drawn: a token, or an atom (its tokens in runs that never break: `min=1,` stays whole) with what follows it. */
type Piece = { readonly token: SigToken } | { readonly runs: readonly Run[] };
/** Tokens that never break, and what comes before them: a space, or a place to break with no space (before `{options}`). */
interface Run { readonly tokens: SigToken[]; readonly before: 'space' | 'break' | 'none' }

const pieces = computed<Piece[]>(() => {
  const out: Piece[] = [];
  props.segments.forEach((s, i) => {
    if ('atom' in s) {
      // runs split at each space (the space between them is where a line may break), so an atom too wide for the line breaks only between its options
      // and before the `{` of a type's options (`list<hub/LongText>` | `{maxLength=20}`)
      const runs: Run[] = [{ tokens: [], before: 'none' }];
      s.atom.forEach((t, k) => {
        const last = runs[runs.length - 1];
        const prev = s.atom[k - 1];
        if (t.kind === 'space') { runs.push({ tokens: [], before: 'space' }); return; }
        if (t.text === '{' && prev !== undefined && (prev.kind === 'type' || prev.text === '>') && last !== undefined && last.tokens.length > 0) { runs.push({ tokens: [t], before: 'break' }); return; }
        last?.tokens.push(t);
      });
      const next = props.segments[i + 1];
      if (next !== undefined && !('atom' in next) && next.kind === 'punct') { runs[runs.length - 1]?.tokens.push(next); }
      out.push({ runs: runs.filter((r) => r.tokens.length > 0) });
      return;
    }
    const before = props.segments[i - 1];
    if (s.kind === 'punct' && before !== undefined && 'atom' in before) { return; }
    out.push({ token: s });
  });
  return out;
});
</script>

<template>
  <template v-for="(piece, j) in pieces" :key="j">
    <span v-if="'runs' in piece" class="atom"><template v-for="(run, r) in piece.runs" :key="r">{{ run.before === 'space' ? ' ' : '' }}<wbr v-if="run.before === 'break'"><span class="run"><span v-for="(t, k) in run.tokens" :key="k" :class="`t-${t.kind}`">{{ t.text }}</span></span></template></span>
    <span v-else :class="`t-${piece.token.kind}`">{{ piece.token.text }}</span>
  </template>
</template>

<style scoped>
/* an inline block: it moves to the next line whole, and if it must break, its own lines start under its start */
.atom { display: inline-block; max-width: 100%; text-indent: 0; white-space: normal; vertical-align: top; }
.run { white-space: pre; }
/* a long string (a pattern) breaks anywhere rather than running off the box */
.run .t-string { white-space: normal; overflow-wrap: anywhere; }
.t-comment { color: var(--text-faint); font-style: italic; }
.t-string { color: light-dark(oklch(0.5 0.13 150), oklch(0.78 0.12 150)); }
.t-number, .t-literal { color: light-dark(oklch(0.55 0.15 50), oklch(0.8 0.12 60)); }
.t-type { color: light-dark(oklch(0.5 0.12 290), oklch(0.78 0.1 290)); }
.t-option { color: light-dark(oklch(0.5 0.1 220), oklch(0.78 0.09 220)); }
.t-name, .t-fn { color: var(--text); font-weight: var(--weight-medium); }
.t-optional { color: light-dark(oklch(0.55 0.16 30), oklch(0.78 0.13 40)); font-weight: var(--weight-strong); }
.t-punct, .t-arrow { color: var(--text-dim); }
.t-word { color: var(--text); }
</style>
