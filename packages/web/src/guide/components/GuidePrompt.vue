<script setup lang="ts">
/**
 * The first-sign-in card on the chat's start page: what the Setup guide is, with Start and Not now. It shows until the
 * person opens the guide from it, says Not now, or the guide is finished (`GuideStore.promptShown`).
 */
import { useRouter } from 'vue-router';
import { links } from '../../app/routes.ts';
import { useStores } from '../../state/stores.ts';
import { UiButton, UiCard } from '../../ui/index.ts';

const { guide } = useStores();
const router = useRouter();

async function start(): Promise<void> {
  void guide.dismissPrompt();
  await router.push(links.setupGuide());
}
</script>

<template>
  <UiCard v-if="guide.promptShown.value" class="prompt" title="New here? Start with the Setup guide" data-testid="guide-prompt">
    <p class="text">
      It goes through fnloom one step at a time: what each part is, what your hub has set up, and what to do next. Leave it whenever you like and come back from <strong>Guides</strong> in the menu under your name, at the foot of the sidebar.
    </p>
    <template #footer>
      <div class="actions">
        <UiButton variant="ghost" data-testid="guide-prompt-later" @click="guide.dismissPrompt()">Not now</UiButton>
        <UiButton variant="primary" icon-right="arrow-right" data-testid="guide-prompt-start" @click="start">Start the guide</UiButton>
      </div>
    </template>
  </UiCard>
</template>

<style scoped>
.prompt { width: min(100%, 34rem); text-align: left; }
.text { margin: 0; color: var(--text-dim); font-size: var(--text-sm); }
.actions { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: var(--space-2); }
</style>
