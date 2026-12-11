<script setup lang="ts">
/**
 * Settings › Hub (admins): how people sign in to Google, Microsoft, Dropbox, GitHub and GitLab from this hub, a row per
 * provider (`SignInAppRow`): through fnloom.com or an app of the hub's own.
 */
import { computed, onMounted } from 'vue';
import { useStores } from '../../state/stores.ts';
import { UiBanner, UiCard } from '../../ui/index.ts';
import SignInAppRow from './SignInAppRow.vue';

const { admin } = useStores();
const store = admin.signInApps;
const apps = computed(() => store.apps.value.value ?? []);

onMounted(() => { void store.load(); });
</script>

<template>
  <UiCard title="Sign-in apps" subtitle="How people sign in to Google, Microsoft, Dropbox, GitHub and GitLab from this hub, for connected systems and sources." data-testid="sign-in-apps">
    <UiBanner v-if="store.apps.problem.value !== ''" tone="danger">{{ store.apps.problem.value }}</UiBanner>
    <p v-else-if="store.apps.loading.value && apps.length === 0" class="dim">Loading…</p>
    <ul v-else class="apps">
      <li v-for="app in apps" :key="app.provider" class="app" :data-provider="app.provider" data-testid="sign-in-app">
        <SignInAppRow :app="app" />
      </li>
    </ul>
  </UiCard>
</template>

<style scoped>
.apps { display: grid; gap: var(--space-3); margin: 0; padding: 0; list-style: none; }
.app { padding-top: var(--space-3); border-top: 1px solid var(--border); }
.app:first-child { padding-top: 0; border-top: 0; }
.dim { margin: 0; color: var(--text-dim); font-size: var(--text-sm); }
</style>
