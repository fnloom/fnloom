<script setup lang="ts">
/**
 * Under a sign-in problem: when fnloom.com can't send the person back to this page (plain http on a network address,
 * the hub's `NO_SECURE_RETURN`), the way on, one tap each: signing in with a code (`code`, when the page offers it:
 * nothing has to open the hub's address), this page on the hub's secure address (the hub answers https on the same
 * port), or Settings › App, which shows it. Nothing for any other problem.
 */
import { computed } from 'vue';
import { RouterLink } from 'vue-router';
import { links } from '../app/routes.ts';
import { UiIcon } from '../ui/index.ts';

const props = withDefaults(defineProps<{
  problem: string;
  /** Start signing in with a code instead (absent: the page has no code sign-in). */
  code?: (() => unknown) | undefined;
}>(), { code: undefined });

/** Whether the problem is that the hub has no return address fnloom.com takes from here. */
const shown = computed(() => props.problem.includes('fnloom.com can only send you back'));
/** This page over https on the same address, when it is plain http now. */
const secure = computed(() => {
  if (window.location.protocol !== 'http:') { return undefined; }
  const url = new URL(window.location.href);
  url.protocol = 'https:';
  return url.toString();
});
</script>

<template>
  <div v-if="shown" class="secure-help" data-testid="secure-address-help">
    <button v-if="code !== undefined" type="button" class="go first" data-testid="secure-address-code" @click="code()"><UiIcon name="key" :size="14" />Sign in with a code instead</button>
    <a v-if="secure" class="go" :href="secure" data-testid="open-secure-address"><UiIcon name="shield" :size="14" />Open this page on the secure address</a>
    <RouterLink class="go" :to="links.settings('app')" data-testid="secure-address-settings"><UiIcon name="arrow-right" :size="14" />Back to the app: Settings › App</RouterLink>
  </div>
</template>

<style scoped>
.secure-help { display: flex; flex-wrap: wrap; gap: var(--space-2); margin-top: var(--space-2); }
.go {
  display: inline-flex; align-items: center; gap: var(--space-2); padding: var(--space-1) var(--space-3); border: 1px solid var(--border-strong);
  border-radius: var(--radius); color: var(--text); font-size: var(--text-sm); text-decoration: none;
}
.go:hover { background: var(--surface-2); }
button.go { background: none; font: inherit; font-size: var(--text-sm); cursor: pointer; }
.go.first { border-color: var(--accent); color: var(--accent); font-weight: var(--weight-strong); }
.go:focus-visible { outline: none; box-shadow: var(--ring); }
</style>
