<script setup lang="ts">
/**
 * The `SignInApp` app part (`AppPartComponents.SignInApp`): one provider's sign-in setting, as Settings › Hub › Sign-in
 * apps draws it (`SignInAppRow`), for a system's config page to show beside its own settings (Google Drive's Google, a
 * GitLab source's GitLab). It is a hub setting, shared by every system that signs in to the provider, so it saves on
 * its own (its Save), never with the config page's.
 */
import type { SignInAppProps } from '@fnloom/sdk';
import { computed, onMounted } from 'vue';
import { useStores } from '../../state/stores.ts';
import { UiBanner } from '../../ui/index.ts';
import SignInAppRow from './SignInAppRow.vue';

const props = defineProps<SignInAppProps>();

const { admin } = useStores();
const store = admin.signInApps;
const app = computed(() => store.apps.value.value?.find((one) => one.provider === props.provider));

onMounted(() => { void store.load(); });
</script>

<template>
  <div class="part" :data-provider="provider" :data-testid="testid ?? 'sign-in-app'">
    <UiBanner v-if="store.apps.problem.value !== ''" tone="danger">{{ store.apps.problem.value }}</UiBanner>
    <p v-else-if="app === undefined && store.apps.loading.value" class="dim">Loading…</p>
    <p v-else-if="app === undefined" class="dim">This hub doesn’t sign in to {{ provider }}.</p>
    <template v-else>
      <SignInAppRow :app="app" />
      <p class="dim note" data-testid="sign-in-app-shared">Saved on its own with its Save, for every system that signs in to {{ app.label }}; the page’s Save doesn’t change it. It is also under Settings › Hub › Sign-in apps.</p>
    </template>
  </div>
</template>

<style scoped>
.part { display: grid; gap: var(--space-2); min-width: 0; }
.dim { margin: 0; color: var(--text-dim); font-size: var(--text-sm); }
.note { font-size: var(--text-xs); }
</style>
