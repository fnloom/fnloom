<script setup lang="ts">
/**
 * A config component's page: its sections in a column, and a footer that stays in view saying what isn't saved yet
 * ("2 unsaved changes") and how many problems stop it saving, with Discard and Save. The page that draws the component
 * saves (`ConfigHost`); the component only calls `change`. `problems` are the component's own (by field path); the
 * config type's are added from the host. Outside a config page (a test) the footer only says what it knows.
 *
 * A first run whose empty config already passes the config type (the host's `blank`) can be saved as it is, with no
 * change handed back first: the footer says it is ready, and Save keeps it.
 */
import { computed, onBeforeUnmount, ref } from 'vue';
import { countChanges, problemsByPath, type ConfigProblems } from './config-kit.ts';
import { useConfigHost, useConfigParts } from './config-parts.ts';

const props = withDefaults(defineProps<{ problems?: ConfigProblems; testid?: string }>(), { problems: () => ({}), testid: 'config-page' });
const host = useConfigHost();
const { Button, Icon } = useConfigParts();
const release = host?.claimSave();
onBeforeUnmount(() => { release?.(); });

const changes = computed(() => (host === undefined ? 0 : countChanges(host.saved, host.draft)));
/** Every problem once: the component's own (in its words), then the type's at paths the component says nothing about. */
const lines = computed((): readonly string[] => {
  const typed = Object.entries(problemsByPath(host?.problems ?? [])).filter(([path]) => (props.problems[path]?.length ?? 0) === 0);
  const own = Object.values(props.problems).flat();
  return [...new Set([...own, ...typed.flatMap(([path, found]) => found.map((line) => (path === '' ? line : `${path}: ${line}`)))])];
});
const listed = ref(false);
/** Nothing saved and nothing typed yet: a first run, whose missing fields aren't problems yet. */
const fresh = computed(() => host !== undefined && host.saved === undefined && changes.value === 0);
/** What Save would keep: the draft, or on a first run with nothing handed back, the empty config when it passes. */
const saving = computed(() => (host === undefined ? undefined : host.draft ?? (host.saved === undefined ? host.blank : undefined)));
/** A first run that can be saved as it stands. */
const ready = computed(() => fresh.value && saving.value !== undefined && lines.value.length === 0);
const status = computed(() => {
  if (ready.value) { return 'Ready to save as it is'; }
  if (fresh.value) { return 'Not set up yet'; }
  if (lines.value.length > 0) { return `${String(lines.value.length)} ${lines.value.length === 1 ? 'problem' : 'problems'} to fix`; }
  if (changes.value > 0) { return `${String(changes.value)} unsaved ${changes.value === 1 ? 'change' : 'changes'}`; }
  return host?.saved === undefined ? 'Not saved yet' : 'All changes saved';
});
const tone = computed(() => (fresh.value ? 'quiet' : lines.value.length > 0 ? 'danger' : changes.value > 0 ? 'accent' : 'quiet'));
const canSave = computed(() => host !== undefined && !host.busy && lines.value.length === 0 && saving.value !== undefined && (changes.value > 0 || host.saved === undefined));
</script>

<template>
  <div class="config-page" :data-testid="testid">
    <slot />
    <footer class="footer" :class="tone" data-testid="config-footer" :data-changes="changes" :data-problems="lines.length">
      <div class="line">
        <button v-if="lines.length > 0 && !fresh" type="button" class="status" :aria-expanded="listed ? 'true' : 'false'" data-testid="config-footer-status" @click="listed = !listed">
          <component :is="Icon" name="warning" :size="16" />{{ status }}<component :is="Icon" :name="listed ? 'chevron-down' : 'chevron-right'" :size="14" />
        </button>
        <span v-else class="status" data-testid="config-footer-status"><component :is="Icon" :name="ready ? 'check' : fresh ? 'info' : changes > 0 ? 'dot' : 'check'" :size="16" />{{ status }}</span>
        <span v-if="host !== undefined" class="buttons">
          <component :is="Button" v-if="changes > 0" variant="ghost" size="sm" data-testid="config-discard" @click="host.revert()">Discard</component>
          <component :is="Button" variant="primary" size="sm" icon="check" :loading="host.busy" :disabled="!canSave" data-testid="config-save" @click="host.save()">Save</component>
        </span>
      </div>
      <ul v-if="listed && lines.length > 0" class="problems" data-testid="config-footer-problems"><li v-for="line in lines" :key="line">{{ line }}</li></ul>
    </footer>
  </div>
</template>

<style scoped>
.config-page { display: grid; gap: var(--space-4); min-width: 0; }
.footer {
  position: sticky; bottom: calc(var(--space-2) + var(--safe-bottom, 0px)); z-index: var(--z-sticky, 5); display: grid; gap: var(--space-2);
  padding: var(--space-2) var(--space-2) var(--space-2) var(--space-4); border: 1px solid var(--border); border-radius: var(--radius-lg); background: var(--surface); box-shadow: var(--shadow);
}
.footer.danger { border-color: var(--danger); }
.footer.accent { border-color: var(--accent); }
.line { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--space-2); min-height: var(--control-sm, 32px); }
.status { display: inline-flex; align-items: center; gap: var(--space-2); padding: 0; border: 0; background: none; color: var(--text-dim); font: inherit; font-size: var(--text-sm); }
button.status { cursor: pointer; }
.danger .status { color: var(--danger); font-weight: var(--weight-medium); }
.accent .status { color: var(--accent); font-weight: var(--weight-medium); }
.buttons { display: flex; gap: var(--space-2); margin-left: auto; }
.problems { display: grid; gap: var(--space-1); margin: 0; padding: 0 var(--space-2) var(--space-2) var(--space-5); color: var(--danger); font-size: var(--text-sm); }
</style>
