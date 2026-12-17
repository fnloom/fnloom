<script setup lang="ts">
/**
 * fs's own approval card for `fs/edit` (`client({ approvals })`): the file, the change as a diff (the text it finds
 * above, the text it puts in below), the sensitive files the hub found, and the new text as a field the person can
 * change before approving. The diff follows the field as they type; "Approve with changes" sends the edited call,
 * which the hub checks again (a refusal shows here; a change that needs a fresh look comes back as a fresh card).
 * Deny takes an optional reason the agent reads.
 */
import { APP_COMPONENTS, type ApprovalViewOf } from '@fnloom/sdk';
import { computed, inject, ref, watch } from 'vue';
import type { fs } from '../../shared/index.ts';
import DiffBody from '../DiffBody.vue';
import { diffBlocks, diffLines, diffStats } from '../diff.ts';
import { cardFlags, useAnswer } from './answer.ts';

const view = defineProps<ApprovalViewOf<typeof fs, 'edit'>>();
const parts = inject(APP_COMPONENTS, undefined);

/** The new text as the person has it now. */
const replace = ref(view.args.replace);
const denying = ref(false);
const reason = ref('');
watch(() => view.approval, () => { replace.value = view.args.replace; denying.value = false; reason.value = ''; });

/** Whether the person may change the new text (the fn allows edits, and doesn't lock `replace`). */
const canChange = computed(() => view.editable && !view.locked.includes('replace'));
const changed = computed(() => replace.value !== view.args.replace);
const lines = computed(() => diffLines(view.args.find, replace.value));
const blocks = computed(() => diffBlocks(lines.value, 3));
const stats = computed(() => diffStats(lines.value));
const flags = computed(() => cardFlags(view.preview));
const { busy, problem, asked, send } = useAnswer();

function approveCall(): void {
  void send(() => view.approve(changed.value ? { args: { ...view.args, replace: replace.value } } : undefined));
}
function declineCall(): void {
  void send(() => view.decline(reason.value.trim()));
}
</script>

<template>
  <div class="fs-approval" data-testid="fs-edit-approval">
    <p class="target"><span class="verb">Edit</span> <code class="path">{{ view.args.path }}</code><span v-if="view.args.all" class="all">every match</span></p>
    <p class="stats" aria-live="polite"><span class="added">+{{ stats.added }}</span> <span class="removed">−{{ stats.removed }}</span><span v-if="changed" class="mine">your version</span></p>
    <div class="diff"><DiffBody :blocks="blocks" :label="`The change to ${view.args.path}`" /></div>
    <ul v-if="flags.length > 0" class="flags" aria-label="Sensitive files">
      <li v-for="flag in flags" :key="flag.path"><code>{{ flag.path }}</code> {{ flag.why }}</li>
    </ul>
    <template v-if="canChange">
      <component :is="parts.Textarea" v-if="parts" v-model="replace" label="New text" hint="Change it here; the diff above follows." :rows="4" :max-rows="12" data-testid="fs-edit-replace" />
      <textarea v-else v-model="replace" aria-label="New text" rows="4" data-testid="fs-edit-replace" />
    </template>
    <p v-if="asked !== ''" class="asked" role="status">{{ asked }}</p>
    <p v-if="problem !== ''" class="problem" role="alert" data-testid="fs-approval-problem">{{ problem }}</p>
    <component :is="parts.Input" v-if="parts && denying" v-model="reason" label="Why not? (optional)" placeholder="Tell the agent what to do instead" size="sm" />
    <div v-if="parts" class="buttons">
      <component :is="parts.Button" v-if="changed" size="sm" variant="ghost" @click="replace = view.args.replace">Undo my changes</component>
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
.all { color: var(--text-dim); font-size: var(--text-xs); }
.stats { display: flex; gap: var(--space-2); margin: 0; font: var(--text-xs) var(--mono); }
.added { color: var(--ok); }
.removed { color: var(--danger); }
.mine { color: var(--accent); font-family: var(--font); }
.diff { min-width: 0; border: 1px solid var(--border); border-radius: var(--radius-sm); overflow: hidden; }
.flags { display: grid; gap: 2px; margin: 0; padding: var(--space-2) var(--space-3); border-radius: var(--radius-sm); background: var(--warn-soft); color: var(--text); font-size: var(--text-xs); list-style: none; }
.asked { margin: 0; color: var(--warn); font-size: var(--text-sm); }
.problem { margin: 0; padding: var(--space-2) var(--space-3); border-radius: var(--radius-sm); background: var(--danger-soft); color: var(--danger); font-size: var(--text-sm); }
.buttons { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: var(--space-2); }
textarea { width: 100%; font: var(--text-sm) var(--mono); }
</style>
