<script setup lang="ts">
/**
 * The system's config page: an example to copy, drawn with the SDK's config kit (`@fnloom/sdk/client-ui`) so it looks
 * like the app's own settings, light and dark, on a phone first. The contract names it (`configComponent`) and the
 * client lists it (`configs` in `index.ts`). The page around it saves: this only hands the edited draft back with
 * `change`. TODO: make it the system's own, or delete it with the example config.
 */
import type { ConfigViewOf } from '@fnloom/sdk';
import { ConfigAdvanced, ConfigCheck, ConfigPage, ConfigSecret, ConfigSection, ConfigStart, ConfigText } from '@fnloom/sdk/client-ui';
import { problemAt, problemsByPath, type CheckOutcome, type ConfigProblems } from '@fnloom/sdk/client-ui/state';
import { computed, ref, watch } from 'vue';
import type { template } from '../shared/index.ts';
import { EMPTY_CONFIG, templateProblems, withField, type TemplateConfig } from './config.ts';

// config (as saved, then the draft; undefined before the first save), type, validate, change, and system
const props = defineProps<ConfigViewOf<typeof template>>();

const config = computed((): TemplateConfig => props.config ?? EMPTY_CONFIG);
function set(key: keyof TemplateConfig, text: string | undefined): void {
  props.change(withField(config.value, key, text));
}

// the page's own problems in words, and the gin type's for a field the page says nothing about
const typed = ref<ConfigProblems>({});
watch(config, async (value) => { typed.value = problemsByPath(await props.validate(value)); }, { immediate: true });
const own = computed(() => templateProblems(config.value));
const at = (path: string): string => problemAt(own.value, path) || problemAt(typed.value, path);

// a config action (the contract's `configComponent.actions`), answered at once by the running system; a saved token
// comes as SECRET_KEPT, which the server takes as the saved one
const test = async (): Promise<CheckOutcome> => {
  const found = await props.system.send.test_connection({ url: config.value.url ?? '', token: config.value.token ?? null }).result;
  return found.ok ? { ok: true, title: 'It answered', detail: found.detail } : { ok: false, title: 'It didn’t answer', detail: found.detail };
};

const advancedOpen = ref(false);
</script>

<template>
  <!-- ConfigPage: the sections in a column, and a footer saying what is unsaved and what stops saving -->
  <ConfigPage :problems="own" testid="template-config">
    <!-- first run only: where to start, in a sentence and a few steps -->
    <ConfigStart
      v-if="props.config === undefined" title="Start here: connect the service"
      body="Give its address and a token, then test them." :steps="['Paste the address and the token.', 'Press Test connection.', 'Save.']"
    />

    <!-- a section per thing a person decides, each with a line saying what it is for -->
    <ConfigSection title="Connection" about="Where the service is, and how this system signs in to it." icon="link" testid="template-connection">
      <ConfigText
        :model-value="config.url ?? ''" label="Address" help="The service’s address, from its settings." type="url" placeholder="https://service.example.com"
        :problem="at('url')" testid="template-url" @update:model-value="set('url', $event)"
      />
      <!-- a secret is masked, and once saved reads "Set" with Replace and Clear: it is never shown again -->
      <ConfigSecret :model-value="config.token" label="Token" help="Sealed once saved." :problem="at('token')" testid="template-token" @update:model-value="set('token', $event)" />
      <ConfigCheck :run="test" :disabled="config.url === undefined" wait-for="Type the address first." testid="template-test" />
    </ConfigSection>

    <!-- what most people leave alone, folded away -->
    <ConfigAdvanced v-model:open="advancedOpen" summary="Settings most people never change." testid="template-advanced">
      <p class="note">TODO: rare settings go here (timeouts, retries), each with its default.</p>
    </ConfigAdvanced>
  </ConfigPage>
</template>

<style scoped>
/* the app's tokens (var(--space-*), var(--text-*)), so it follows the theme */
.note { margin: 0; color: var(--text-dim); font-size: var(--text-sm); }
</style>
