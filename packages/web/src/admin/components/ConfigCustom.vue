<script setup lang="ts">
/**
 * A system's own config component (build 7), loaded from its client build: it gets the config being edited, its gin
 * type, gin's check of a value and the system's client (its config actions, answered at once), and emits `change`
 * with a new value. Save sends that value; the hub checks it again with the gin type. While the build loads a skeleton
 * shows; a build that fails to load says so, and the gin form (when shown beside it) still works. A build no admin
 * approved yet is never loaded: a short line says so.
 *
 * Its parts get the app's admin parts (`APP_PARTS`, as under a system page) and the page's host (`CONFIG_HOST`: saved
 * and draft, the problems, Save and Discard), so the SDK's config kit draws it like the app's own settings. A component
 * drawn with the kit's `ConfigPage` has its Save in the kit's footer, and this card's own Save row steps aside.
 */
import { SECRET_KEPT, type GinTypeDef, type InstanceName, type Json } from '@fnloom/core';
import { APP_PARTS, CONFIG_HOST, type ConfigHost } from '@fnloom/sdk';
import { jsonAt } from '@fnloom/sdk/client-ui/state';
import { computed, inject, provide, reactive, ref, shallowRef, watch, type Component } from 'vue';
import { useRouter } from 'vue-router';
import { GIN_TYPES, LOCAL_TYPES } from '../../gin/types.ts';
import { appParts } from '../../system-pages/logic.ts';
import { APP_PART_COMPONENTS, pageBytes } from '../../system-pages/shared.ts';
import { UiBanner, UiButton, UiCard, UiSkeleton } from '../../ui/index.ts';
import { UNAPPROVED_CONFIG, type ConfigComponentRef, type ConfigComponents, type ConfigViewProps } from '../state/config-component.ts';

const props = withDefaults(defineProps<{
  target: ConfigComponentRef;
  loader: ConfigComponents;
  type: GinTypeDef;
  value: Json | undefined;
  busy?: boolean;
  /** The instance whose config this is (its config actions go to it); the system's default instance when left out. */
  instance?: InstanceName | undefined;
}>(), { busy: false, instance: undefined });
const emit = defineEmits<{ save: [value: Json] }>();

const types = inject(GIN_TYPES, LOCAL_TYPES);
const router = useRouter();
const component = shallowRef<Component | undefined>(undefined);
const problem = shallowRef('');
const draft = shallowRef<Json | undefined>(props.value);
watch(() => props.value, (value) => { draft.value = value; });

watch(() => props.target, async (target) => {
  component.value = undefined;
  problem.value = '';
  // its code runs as you: not before an admin approved this build
  if (!target.approved) { return; }
  try {
    component.value = await props.loader.load(target);
  } catch (error) {
    problem.value = error instanceof Error ? error.message : `Couldn't load ${target.system}'s config component.`;
  }
}, { immediate: true });

/**
 * gin's problems with a value, one sentence each. A secret the hub keeps comes as `SECRET_KEPT` in its place, which a
 * secret that is a record of text (an MCP server's environment, header values) doesn't fit: no problem is found there.
 */
function check(value: Json): string[] {
  const checker = types.checker(props.type);
  if (checker === undefined) { return []; }
  const kept = (path: string): boolean => path.split('.').some((_, at, parts) => jsonAt(value, parts.slice(0, at + 1).join('.')) === SECRET_KEPT);
  return checker(value).filter((issue) => !kept(issue.path)).map((issue) => (issue.path === '' ? issue.message : `${issue.path}: ${issue.message}`));
}

const system = computed(() => props.loader.client(props.target.system, props.instance));
const viewProps = computed<ConfigViewProps>(() => ({
  config: draft.value, type: props.type, validate: (value) => Promise.resolve(check(value)), system: system.value, change: (value) => { draft.value = value; },
}));
/**
 * A value the component emits as `change` (its old way of handing the draft back). A native `change` event from a radio,
 * select or checkbox inside it bubbles to its root under the same name and is never a config: it is ignored, or it
 * would replace the draft (the kit's choices and the sign-in part's radios fire one).
 */
function handBack(value: Json | Event): void {
  if (value instanceof Event) { return; }
  draft.value = value;
}
const problems = computed(() => (draft.value === undefined ? [] : check(draft.value)));
const changed = computed(() => JSON.stringify(draft.value) !== JSON.stringify(props.value));
/** A first run's empty config, when it already passes the type: saved as it is when the component hands nothing back. */
const blank = computed((): Json | undefined => (props.value === undefined && check({}).length === 0 ? {} : undefined));
/** What Save keeps: the draft, else the blank config. */
const saving = computed(() => draft.value ?? blank.value);
const canSave = computed(() => (changed.value || props.value === undefined) && saving.value !== undefined && problems.value.length === 0);
function save(): void {
  if (saving.value !== undefined && canSave.value) { emit('save', saving.value); }
}

// the kit's parts draw with the app's admin parts, as under a system page, and save through this card
provide(APP_PARTS, appParts({
  navigate: (to, replace) => { void (replace ? router.replace(to) : router.push(to)); },
  resolve: (to) => router.resolve(to).href,
  components: APP_PART_COMPONENTS,
  bytes: pageBytes,
}));
const claims = ref(0);
const host: ConfigHost = reactive({
  saved: computed(() => props.value),
  draft: computed(() => draft.value),
  problems: computed(() => problems.value),
  busy: computed(() => props.busy),
  blank: computed(() => blank.value),
  save,
  revert: () => { draft.value = props.value; },
  claimSave: () => {
    claims.value += 1;
    let released = false;
    return () => { if (!released) { released = true; claims.value -= 1; } };
  },
});
provide(CONFIG_HOST, host);
const ownSave = computed(() => claims.value === 0);
</script>

<template>
  <UiCard v-if="!target.approved || problem !== '' || component === undefined || target.decl.mode === 'beside'" :title="`${target.system}’s own settings`" subtitle="Drawn by the system itself; the hub still checks the config before saving." data-testid="config-custom">
    <div class="body">
      <p v-if="!target.approved" class="held" data-testid="config-custom-unapproved">{{ UNAPPROVED_CONFIG }}</p>
      <UiBanner v-else-if="problem !== ''" tone="danger">{{ problem }}</UiBanner>
      <UiSkeleton v-else-if="component === undefined" :lines="3" />
      <component :is="component" v-else v-bind="viewProps" @change="handBack" />
      <template v-if="component !== undefined && ownSave">
        <ul v-if="changed && problems.length > 0" class="problems" data-testid="config-custom-problems">
          <li v-for="line in problems" :key="line">{{ line }}</li>
        </ul>
        <div class="actions">
          <UiButton variant="primary" :disabled="!canSave" :loading="busy" data-testid="config-custom-save" @click="save">Save config</UiButton>
        </div>
      </template>
    </div>
  </UiCard>
  <div v-else class="replace" data-testid="config-custom">
    <component :is="component" v-bind="viewProps" @change="handBack" />
    <template v-if="ownSave">
      <ul v-if="changed && problems.length > 0" class="problems" data-testid="config-custom-problems">
        <li v-for="line in problems" :key="line">{{ line }}</li>
      </ul>
      <div class="actions">
        <UiButton variant="primary" :disabled="!canSave" :loading="busy" data-testid="config-custom-save" @click="save">Save config</UiButton>
      </div>
    </template>
  </div>
</template>

<style scoped>
.body, .replace { display: grid; gap: var(--space-3); min-width: 0; }
.held { margin: 0; color: var(--text-2); font-size: var(--text-sm); }
.problems { margin: 0; padding-left: var(--space-5); color: var(--danger); font-size: var(--text-sm); }
.actions { display: flex; justify-content: flex-end; }
</style>
