<script setup lang="ts">
/**
 * A folder on the machine the system runs on (`v-model` is its absolute path): typed by hand, or picked with Browse,
 * which lists drives and folders through the system (`list`, one of its config actions answering a `FolderList`).
 * A relative path is never taken: it is refused in words. Once the path looks right, `check` (a config action
 * answering a `PathCheck`) says whether it is there and can be written (`wantsWrite`). When listing fails the picker
 * says so and the path can still be typed.
 */
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import { pathCheckWords, pathProblem, type FolderList, type PathCheck } from './config-kit.ts';
import { useConfigParts } from './config-parts.ts';
import ConfigField from './ConfigField.vue';
import { problemText } from './problems.ts';

const props = withDefaults(defineProps<{
  label: string; help?: string; problem?: string; placeholder?: string; required?: boolean; wantsWrite?: boolean;
  list?: ((path: string | null) => Promise<FolderList>) | undefined; check?: ((path: string) => Promise<PathCheck>) | undefined; delay?: number; testid?: string;
}>(), { help: '', problem: '', placeholder: '/home/you/projects', required: true, wantsWrite: false, list: undefined, check: undefined, delay: 400, testid: 'config-path' });
const path = defineModel<string>({ required: true });
const { Input, Button, Dialog, Skeleton, Icon, Banner } = useConfigParts();

// ── the typed path, and its check ──
const own = computed(() => pathProblem(path.value, { required: props.required }));
const checked = ref<{ readonly path: string; readonly result: PathCheck } | { readonly path: string; readonly failed: string } | undefined>(undefined);
let timer: ReturnType<typeof setTimeout> | undefined;
watch([path, own], ([at, problem]) => {
  clearTimeout(timer);
  if (props.check === undefined || problem !== '' || at.trim() === '') { checked.value = undefined; return; }
  const check = props.check;
  timer = setTimeout(() => {
    check(at.trim()).then(
      (result) => { if (path.value.trim() === at.trim()) { checked.value = { path: at.trim(), result }; } },
      (error: unknown) => { if (path.value.trim() === at.trim()) { checked.value = { path: at.trim(), failed: problemText(error, 'the system didn’t answer.') }; } },
    );
  }, props.delay);
}, { immediate: true });
onBeforeUnmount(() => { clearTimeout(timer); });
const checkLine = computed(() => {
  const known = checked.value;
  if (known === undefined || known.path !== path.value.trim()) { return undefined; }
  return 'failed' in known ? { tone: 'neutral' as const, text: `Couldn’t check it: ${known.failed}` } : pathCheckWords(known.result, props.wantsWrite);
});
const shownProblem = computed(() => (own.value !== '' && path.value.trim() !== '' ? own.value : props.problem !== '' ? props.problem : own.value));

// ── browsing ──
const open = ref(false);
const listing = ref<FolderList | undefined>(undefined);
const loading = ref(false);
const failed = ref('');
async function browse(at: string | null): Promise<void> {
  if (props.list === undefined) { return; }
  loading.value = true;
  failed.value = '';
  try {
    listing.value = await props.list(at);
  } catch (error) {
    failed.value = problemText(error, 'Couldn’t list the folders.');
  } finally {
    loading.value = false;
  }
}
function start(): void {
  open.value = true;
  void browse(own.value === '' && path.value.trim() !== '' ? path.value.trim() : null);
}
function choose(): void {
  if (listing.value?.path !== null && listing.value?.path !== undefined) { path.value = listing.value.path; }
  open.value = false;
}
const icons: Record<'ok' | 'warn' | 'danger' | 'neutral' | 'accent', string> = { ok: 'check', warn: 'warning', danger: 'error', neutral: 'info', accent: 'info' };
</script>

<template>
  <ConfigField :label="label" :help="help" :required="required" :problem="shownProblem" :testid="testid">
    <div class="pick">
      <component :is="Input" v-model="path" class="mono" :label="label" hide-label :placeholder="placeholder" icon="folder" autocomplete="off" data-testid="path-input" />
      <component :is="Button" v-if="list !== undefined" variant="secondary" icon="folder" data-testid="path-browse" @click="start">Browse…</component>
    </div>
    <p v-if="shownProblem === '' && checkLine !== undefined" class="checked" :class="checkLine.tone" data-testid="path-check">
      <component :is="Icon" :name="icons[checkLine.tone]" :size="14" />{{ checkLine.text }}
    </p>
    <component :is="Dialog" v-if="list !== undefined" v-model:open="open" :title="label === 'Folder' ? 'Pick a folder' : `Pick a folder: ${label}`" description="On the machine this system runs on." width="34rem">
      <div class="browser" data-testid="path-browser">
        <div class="where">
          <component :is="Button" size="sm" variant="ghost" icon="arrow-up" :disabled="loading || listing === undefined || listing.path === null" data-testid="path-up" @click="browse(listing?.parent ?? null)">Up</component>
          <code class="here">{{ listing?.path ?? 'This machine' }}</code>
        </div>
        <component :is="Banner" v-if="failed !== ''" tone="danger">{{ failed }} You can still type the full path.</component>
        <component :is="Skeleton" v-else-if="loading" :lines="5" />
        <ul v-else-if="listing !== undefined && listing.folders.length > 0" class="folders">
          <li v-for="folder in listing.folders" :key="folder.path">
            <button type="button" class="folder" :data-path="folder.path" @click="browse(folder.path)"><component :is="Icon" name="folder" :size="16" /><span>{{ folder.name }}</span></button>
          </li>
        </ul>
        <p v-else-if="listing !== undefined" class="none">No folders in here.</p>
        <p v-if="listing?.problem" class="none">{{ listing.problem }}</p>
      </div>
      <template #footer>
        <component :is="Button" variant="ghost" @click="open = false">Cancel</component>
        <component :is="Button" variant="primary" icon="check" :disabled="loading || listing?.path == null" data-testid="path-choose" @click="choose">Use this folder</component>
      </template>
    </component>
  </ConfigField>
</template>

<style scoped>
.pick { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: var(--space-2); align-items: start; }
.mono :deep(input) { font-family: var(--mono); font-size: var(--text-sm); }
.checked { display: flex; align-items: flex-start; gap: var(--space-1); margin: 0; font-size: var(--text-sm); }
.checked > :first-child { flex: none; margin-top: 2px; }
.checked.ok { color: var(--ok); }
.checked.warn { color: var(--warn); }
.checked.danger { color: var(--danger); }
.checked.neutral, .checked.accent { color: var(--text-dim); }
.browser { display: grid; gap: var(--space-3); min-width: 0; }
.where { display: flex; align-items: center; gap: var(--space-2); min-width: 0; }
.here { min-width: 0; color: var(--text-dim); font-size: var(--text-sm); overflow-wrap: anywhere; }
.folders { display: grid; max-height: 50vh; margin: 0; padding: 0; overflow-y: auto; border: 1px solid var(--border); border-radius: var(--radius); list-style: none; }
.folders > li + li { border-top: 1px solid var(--border); }
.folder { display: flex; align-items: center; gap: var(--space-2); width: 100%; padding: var(--space-2) var(--space-3); border: 0; background: none; color: var(--text); text-align: left; cursor: pointer; }
.folder:hover { background: var(--surface-2); }
.folder:focus-visible { outline: none; box-shadow: inset var(--ring); }
.folder > span { min-width: 0; overflow-wrap: anywhere; }
.none { margin: 0; color: var(--text-dim); font-size: var(--text-sm); }
@media (max-width: 479.98px) {
  .pick { grid-template-columns: minmax(0, 1fr); }
  .pick > :last-child { justify-self: start; }
}
</style>
