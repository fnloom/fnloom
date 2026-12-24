<script setup lang="ts">
/**
 * What a bulk run over an artifact's items came to, drawn under its run in the chat: sheet_eval, doc_eval and
 * deck_eval (the answers) and doc_rewrite and deck_rewrite (what was changed). In words first, with a mark when
 * something is missing; then the counts, the text over all answers and the answers; then what has no answer or was not
 * written, always open. Work that waits for the person's OK offers to look at it. Everything shown is the run's result.
 */
import { APP_COMPONENTS, CHAT_HOST } from '@fnloom/sdk';
import { computed, inject, ref } from 'vue';
import type { ArtifactViewValue } from '../shared/index.ts';
import { answerColumns, answerIn, callWords, costWords, EvalView, FIRST, markOf } from './eval-view.ts';
import { libraryHref } from './library.ts';

const props = defineProps<{ artifact: ArtifactViewValue; result: object }>();

const chat = inject(CHAT_HOST, undefined);
const parts = inject(APP_COMPONENTS, undefined);
const view = computed(() => EvalView.parse(props.result));
const mark = computed(() => markOf(view.value));
const all = ref(false);
const shown = computed(() => (all.value ? view.value.results : view.value.results.slice(0, FIRST)));
const columns = computed(() => answerColumns(view.value));
const called = computed(() => view.value.results.some((one) => (one.calls ?? []).length > 0));
const moved = computed(() => [...view.value.moved, ...(view.value.saved?.moved ?? [])]);
const counts = computed(() => Object.entries(view.value.counts).sort(([, a], [, b]) => b - a));
// nothing was done yet by a model that waits for the person
const cost = computed(() => (view.value.waiting !== undefined && view.value.cost === 0 ? '' : costWords(view.value)));

function look(): void { if (view.value.waiting !== undefined) { chat?.navigate(`/run/${view.value.waiting.run}`); } }
function more(): void { if (view.value.more !== undefined) { chat?.navigate(`/resources?uri=${encodeURIComponent(view.value.more)}`); } }
</script>

<template>
  <article class="card" data-testid="eval-card">
    <header class="head">
      <div class="words">
        <h3 class="title">
          {{ artifact.title }}
          <component :is="parts.Badge" v-if="parts && mark" :tone="mark.tone" data-testid="eval-incomplete">{{ mark.words }}</component>
        </h3>
        <p class="says" data-testid="eval-says">{{ view.says }}</p>
        <p v-if="cost !== ''" class="cost">{{ cost }}</p>
      </div>
      <div v-if="parts && chat" class="buttons">
        <component :is="parts.Button" v-if="view.waiting" size="sm" variant="primary" data-testid="eval-look" @click="look">Look and decide</component>
        <component :is="parts.Button" v-if="view.more !== undefined" size="sm" variant="ghost" data-testid="eval-more" @click="more">All results</component>
        <component :is="parts.Button" size="sm" variant="secondary" icon="edit" data-testid="eval-open" @click="chat.navigate(libraryHref(artifact.id))">Open</component>
      </div>
    </header>

    <ul v-if="counts.length > 0" class="counts" data-testid="eval-counts">
      <li v-for="[name, count] in counts" :key="name">{{ name }} <strong>{{ count }}</strong></li>
    </ul>
    <div v-if="parts && view.summary !== undefined" data-testid="eval-summary"><component :is="parts.Markdown" :source="view.summary" /></div>

    <div v-if="view.results.length > 0" class="scroll">
      <table data-testid="eval-answers">
        <thead><tr><th scope="col">Item</th><th v-for="column in columns" :key="column" scope="col">{{ column }}</th><th v-if="called" scope="col">Called</th></tr></thead>
        <tbody>
          <tr v-for="item in shown" :key="item.at">
            <th scope="row">{{ item.at }}</th>
            <td v-for="(column, index) in columns" :key="column">
              {{ answerIn(item, column) }}
              <span v-if="index === 0 && item.sure !== undefined" class="unsure">not sure ({{ Math.round(item.sure * 100) }}%)</span>
            </td>
            <td v-if="called" class="calls">{{ callWords(item.calls) }}</td>
          </tr>
        </tbody>
      </table>
    </div>
    <component :is="parts.Button" v-if="parts && !all && view.results.length > FIRST" size="sm" variant="ghost" class="start" data-testid="eval-all" @click="all = true">Show all {{ view.results.length }}</component>
    <p v-if="view.changed.length > 0" class="line" data-testid="eval-changed">Rewritten: {{ view.changed.join(', ') }}</p>

    <section v-if="view.failed.length > 0" class="missing" data-testid="eval-failed">
      <h4>Not done</h4>
      <ul>
        <li v-for="item in view.failed" :key="item.at">
          <strong>{{ item.at }}</strong>: {{ item.why }}
          <template v-if="callWords(item.calls) !== ''">Called before that: {{ callWords(item.calls) }}.</template>
        </li>
      </ul>
    </section>
    <section v-if="moved.length > 0" class="missing" data-testid="eval-moved">
      <h4>Changed while this ran, so not written over</h4>
      <p class="line">{{ moved.join(', ') }}</p>
    </section>
    <ul v-if="view.notes.length > 0" class="notes"><li v-for="note in view.notes" :key="note">{{ note }}</li></ul>
  </article>
</template>

<style scoped>
.card { display: grid; gap: var(--space-2); min-width: 0; font-size: var(--text-sm); }
.head { display: flex; flex-wrap: wrap; align-items: flex-start; justify-content: space-between; gap: var(--space-2); }
.words { display: grid; flex: 1 1 16rem; gap: 2px; min-width: 0; }
.title { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); margin: 0; font-size: var(--text-sm); font-weight: var(--weight-strong); overflow-wrap: anywhere; }
.says, .cost, .line { margin: 0; overflow-wrap: anywhere; }
.cost { color: var(--text-faint); font-size: var(--text-xs); }
.buttons { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-1); }
.counts { display: flex; flex-wrap: wrap; gap: var(--space-1); margin: 0; padding: 0; list-style: none; }
.counts li { padding: 2px var(--space-2); border: 1px solid var(--border); border-radius: var(--radius); overflow-wrap: anywhere; }
.scroll { max-height: 22rem; overflow: auto; border: 1px solid var(--border); border-radius: var(--radius); }
table { width: 100%; border-collapse: collapse; }
th, td { padding: var(--space-1) var(--space-2); border-bottom: 1px solid var(--border); text-align: left; vertical-align: top; }
td { min-width: 8rem; overflow-wrap: anywhere; white-space: pre-line; }
thead th { position: sticky; top: 0; background: var(--surface); color: var(--text-dim); font-size: var(--text-xs); }
tbody th { max-width: 16rem; font-weight: var(--weight-medium); overflow-wrap: anywhere; }
tbody tr:last-child > * { border-bottom: 0; }
.unsure { color: var(--warn, var(--text-dim)); font-size: var(--text-xs); }
.calls { color: var(--text-dim); font-size: var(--text-xs); }
.start { justify-self: start; }
.missing { display: grid; gap: var(--space-1); padding: var(--space-2); border-left: 3px solid var(--warn, var(--danger)); background: var(--surface); }
.missing h4 { margin: 0; font-size: var(--text-sm); }
.missing ul, .notes { margin: 0; padding-left: var(--space-4); overflow-wrap: anywhere; }
.notes { color: var(--text-dim); font-size: var(--text-xs); }
</style>
