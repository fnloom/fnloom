<script setup lang="ts">
/**
 * Who a task goes to: me, a player (from the setup's players), or any other assignee by kind and id (a person's or
 * group's actor id, an agent fn's name, a chat's or Claude Code session's id), or nobody. `v-model:open`; emits the
 * assignee picked (undefined: nobody).
 */
import { computed, ref, watch } from 'vue';
import { ASSIGNEE_KINDS, type Assignee } from '../../shared/index.ts';
import { useTasks } from '../context.ts';
import { ASSIGNEE_KIND_LABELS } from '../logic/format.ts';

const props = defineProps<{ taskName: string; current?: Assignee | undefined }>();
const open = defineModel<boolean>('open', { required: true });
const emit = defineEmits<{ assign: [assignee: Assignee | undefined] }>();
const { host, setup, me } = useTasks();
const { Dialog, Select, Input, Button } = host.components;

const kind = ref<string>('me');
const id = ref('');
const name = ref('');
watch(open, (now) => {
  if (!now) { return; }
  const a = props.current;
  kind.value = a === undefined ? 'me' : a.kind === 'person' && a.id === me ? 'me' : a.kind;
  id.value = a?.id ?? '';
  name.value = a?.name ?? '';
});
const kinds = computed(() => [{ value: 'me', label: 'Me' }, ...ASSIGNEE_KINDS.map((k) => ({ value: k, label: ASSIGNEE_KIND_LABELS[k] })), { value: 'none', label: 'Nobody' }]);
const players = computed(() => setup.players.value.map((p) => ({ value: p.id, label: p.value.name })));
const ID_LABELS: Readonly<Record<string, string>> = { person: 'Their actor id', group: 'The group\'s actor id', agent: 'The agent fn (such as code/web_builder)', chat: 'The chat\'s id', claude: 'The Claude Code session\'s id', player: 'Player' };
const idLabel = computed(() => ID_LABELS[kind.value] ?? 'Id');
const ready = computed(() => kind.value === 'me' || kind.value === 'none' || id.value.trim() !== '');

function done(): void {
  const k = ASSIGNEE_KINDS.find((one) => one === kind.value);
  if (kind.value === 'none') { emit('assign', undefined); } else if (kind.value === 'me') { emit('assign', { kind: 'person', id: me, name: host.user.name }); } else if (k !== undefined) {
    const player = k === 'player' ? setup.players.value.find((p) => p.id === id.value)?.value.name : undefined;
    const named = (player ?? name.value).trim();
    emit('assign', { kind: k, id: id.value.trim(), ...(named === '' ? {} : { name: named }) });
  }
  open.value = false;
}
</script>

<template>
  <component :is="Dialog" v-model:open="open" :title="`Assign ${taskName}`" data-testid="assign-dialog">
    <div class="assign">
      <component :is="Select" v-model="kind" :options="kinds" label="Who" />
      <template v-if="kind === 'player'">
        <component :is="Select" v-if="players.length > 0" v-model="id" :options="players" label="Player" />
        <p v-else class="hint">No players yet: add them on the setup page.</p>
      </template>
      <template v-else-if="kind !== 'me' && kind !== 'none'">
        <component :is="Input" v-model="id" :label="idLabel" />
        <component :is="Input" v-model="name" label="Name shown (optional)" />
      </template>
    </div>
    <template #footer>
      <component :is="Button" variant="ghost" @click="open = false">Cancel</component>
      <component :is="Button" variant="primary" :disabled="!ready" data-testid="assign-ok" @click="done">Assign</component>
    </template>
  </component>
</template>

<style scoped>
.assign { display: grid; gap: var(--space-3); }
.hint { margin: 0; color: var(--text-dim); font-size: var(--text-sm); }
</style>
