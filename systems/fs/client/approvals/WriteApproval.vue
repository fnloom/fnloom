<script setup lang="ts">
/**
 * fs's own approval card for `fs/write` (`client({ approvals })`): the file and the whole text it would hold, as a
 * field the person can change before approving (with the change from the agent's text as a diff once they do), and the
 * sensitive files the hub found. "Approve with changes" sends the edited call, which the hub checks again. The path
 * is changed the hub's way (the card's Edit, under Standard card), so a write never lands somewhere unseen.
 */
import { APP_COMPONENTS, type ApprovalViewOf } from '@fnloom/sdk';
import { computed, inject, ref, watch } from 'vue';
import type { fs } from '../../shared/index.ts';
import DiffBody from '../DiffBody.vue';
import { diffBlocks, diffLines, splitLines } from '../diff.ts';
import { cardFlags, useAnswer } from './answer.ts';

const view = defineProps<ApprovalViewOf<typeof fs, 'write'>>();
const parts = inject(APP_COMPONENTS, undefined);

const text = ref(view.args.text);
const denying = ref(false);
const reason = ref('');
watch(() => view.approval, () => { text.value = view.args.text; denying.value = false; reason.value = ''; });

const canChange = computed(() => view.editable && !view.locked.includes('text'));
const changed = computed(() => text.value !== view.args.text);
const count = computed(() => splitLines(text.value).length);
/** The person's change from the agent's text, once they made one. */
const blocks = computed(() => (changed.value ? diffBlocks(diffLines(view.args.text, text.value), 2) : []));
const flags = computed(() => cardFlags(view.preview));
const { busy, problem, asked, send } = useAnswer();

function approveCall(): void {
  void send(() => view.approve(changed.value ? { args: { ...view.args, text: text.value } } : undefined));
}
function declineCall(): void {
  void send(() => view.decline(reason.value.trim()));
}
</script>

<template>
  <div class="fs-approval" data-testid="fs-write-approval">
    <p class="target"><span class="verb">Write</span> <code class="path">{{ view.args.path }}</code><span class="count">{{ count }} {{ count === 1 ? 'line' : 'lines' }}</span></p>
    <ul v-if="flags.length > 0" class="flags" aria-label="Sensitive files">
      <li v-for="flag in flags" :key="flag.path"><code>{{ flag.path }}</code> {{ flag.why }}</li>
    </ul>
    <component :is="parts.Textarea" v-if="parts" v-model="text" label="The file's text" :disabled="!canChange" :rows="6" :max-rows="16" data-testid="fs-write-text" />
    <div v-if="changed" class="diff"><DiffBody :blocks="blocks" :label="`Your change to ${view.args.path}`" /></div>
    <p v-if="asked !== ''" class="asked" role="status">{{ asked }}</p>
    <p v-if="problem !== ''" class="problem" role="alert" data-testid="fs-approval-problem">{{ problem }}</p>
    <component :is="parts.Input" v-if="parts && denying" v-model="reason" label="Why not? (optional)" placeholder="Tell the agent what to do instead" size="sm" />
    <div v-if="parts" class="buttons">
      <component :is="parts.Button" v-if="changed" size="sm" variant="ghost" @click="text = view.args.text">Undo my changes</component>
      <component :is="parts.Button" size="sm" :variant="denying ? 'danger' : 'secondary'" :disabled="busy" data-testid="fs-approval-deny" @click="denying ? declineCall() : (denying = true)">Deny</component>
      <component :is="parts.Button" size="sm" :variant="view.irreversible ? 'danger' : 'primary'" icon="check" :loading="busy" data-testid="fs-approval-approve" @click="approveCall">
        {{ changed ? 'Approve with changes' : 'Approve' }}
      </component>
    </div>
  </div>
</template>

<style scoped>
.fs-approval { display: grid; gap: var(--space-2); min-width: 0; }
.target { display: flex; flex-wrap: wrap; align-items: baseline; gap: var(--space-2); margin: 0; font-size: var(--text-sm); }
.verb { font-weight: var(--weight-medium); }
.path { padding: 0 6px; border-radius: var(--radius-sm); background: var(--surface-2); font-family: var(--mono); font-size: var(--text-xs); overflow-wrap: anywhere; }
.count { color: var(--text-dim); font-size: var(--text-xs); }
.diff { min-width: 0; border: 1px solid var(--border); border-radius: var(--radius-sm); overflow: hidden; }
.flags { display: grid; gap: 2px; margin: 0; padding: var(--space-2) var(--space-3); border-radius: var(--radius-sm); background: var(--warn-soft); color: var(--text); font-size: var(--text-xs); list-style: none; }
.asked { margin: 0; color: var(--warn); font-size: var(--text-sm); }
.problem { margin: 0; padding: var(--space-2) var(--space-3); border-radius: var(--radius-sm); background: var(--danger-soft); color: var(--danger); font-size: var(--text-sm); }
.buttons { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: var(--space-2); }
</style>
