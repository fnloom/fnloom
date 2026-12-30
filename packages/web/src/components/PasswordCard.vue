<script setup lang="ts">
/**
 * Settings › Account: change your password (shown when you sign in with one). The current password first, then the
 * new one twice; once it is changed your other devices are signed out and this one stays. Forgot it? Whoever runs the
 * hub sets a new one with `fnloom reset-password`.
 */
import { computed, ref } from 'vue';
import { PASSWORD_MIN } from '@fnloom/core';
import { useStores } from '../state/stores.ts';
import { UiBanner, UiButton, UiCard, UiInput } from '../ui/index.ts';

const { session, account, toasts } = useStores();
const current = ref('');
const password = ref('');
const again = ref('');
/** Whether the form was sent once, so its checks show only after that. */
const tried = ref(false);

const problems = computed(() => ({
  current: current.value === '' ? 'Type the password you sign in with now.' : '',
  password: password.value.length < PASSWORD_MIN ? `At least ${String(PASSWORD_MIN)} characters.` : password.value === current.value ? 'Choose a password other than the one you have.' : '',
  again: again.value !== password.value ? 'This doesn’t match the new password.' : '',
}));
const shown = (field: 'current' | 'password' | 'again'): string => (tried.value ? problems.value[field] : '');

async function change(): Promise<void> {
  tried.value = true;
  if (Object.values(problems.value).some((problem) => problem !== '')) return;
  const outcome = await account.changePassword(current.value, password.value);
  if (!outcome.ok) return;
  current.value = '';
  password.value = '';
  again.value = '';
  tried.value = false;
  const others = outcome.value.signedOut;
  toasts.ok('Password changed', others === 0 ? undefined : `Signed out of ${String(others)} other ${others === 1 ? 'device' : 'devices'}.`);
}
</script>

<template>
  <UiCard title="Password" subtitle="Changing it signs your other devices out; this one stays signed in." data-testid="password-card">
    <form class="stack" novalidate @submit.prevent="change">
      <!-- for password managers: whose password this is -->
      <input class="hidden" type="text" name="username" autocomplete="username" :value="session.user.value?.email ?? ''" readonly tabindex="-1" aria-hidden="true">
      <UiInput v-model="current" type="password" label="Current password" name="current-password" autocomplete="current-password" :error="shown('current')" data-testid="password-current" />
      <UiInput
        v-model="password" type="password" label="New password" name="new-password" autocomplete="new-password" :hint="`At least ${PASSWORD_MIN} characters.`"
        :error="shown('password')" data-testid="password-new"
      />
      <UiInput v-model="again" type="password" label="New password again" name="new-password-again" autocomplete="new-password" :error="shown('again')" data-testid="password-again" @enter="change" />
      <UiBanner v-if="account.passwordChange.problem.value !== ''" tone="danger" data-testid="password-problem">{{ account.passwordChange.problem.value }}</UiBanner>
      <p class="dim note">Forgot it? Whoever runs this hub can set a new one with <code>fnloom reset-password</code>.</p>
    </form>
    <template #footer>
      <UiButton icon="key" variant="primary" :loading="account.passwordChange.busy.value" data-testid="password-change" @click="change">Change password</UiButton>
    </template>
  </UiCard>
</template>

<style scoped>
.stack { display: flex; flex-direction: column; gap: var(--space-3); }
.hidden { display: none; }
.dim { color: var(--text-dim); }
.note { margin: 0; font-size: var(--text-xs); }
</style>
