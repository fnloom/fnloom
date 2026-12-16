<script setup lang="ts">
/**
 * Settings › Account: use your own ChatGPT plan. Connecting opens ChatGPT in a new tab; when the hub runs on this
 * computer the card hears it finish by itself, and from another device you paste the address the tab ended on. Connected,
 * it says whose plan it is and what it has; used up or ended, what to do. Only on a hub that offers it.
 */
import { CHATGPT_USAGE_PAGE, type ChatGPTPlanView } from '@fnloom/core';
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { useStores } from '../state/stores.ts';
import { UiBadge, UiBanner, UiButton, UiCard, UiInput } from '../ui/index.ts';

const { chatgptPlan: plan, toasts } = useStores();
const view = computed<ChatGPTPlanView>(() => plan.view.value.value ?? { offered: false, status: 'disconnected', models: [] });
const waiting = computed(() => plan.waiting.value);
const address = ref('');
const connected = computed(() => view.value.status === 'connected');

onMounted(() => { void plan.resume(); });
onBeforeUnmount(() => { plan.leave(); });

async function connect(other = false): Promise<void> {
  address.value = '';
  // opened in the click itself, or the browser blocks it; it goes to ChatGPT once the hub has the page
  const tab = window.open('about:blank', '_blank');
  const started = await plan.start(other);
  if (tab === null) return;
  if (started.ok) { tab.opener = null; tab.location.href = started.value.url; } else { tab.close(); }
}

async function finish(): Promise<void> {
  if (address.value.trim() !== '' && await plan.finish(address.value)) { address.value = ''; }
}

async function disconnect(): Promise<void> {
  const done = await plan.disconnect();
  if (!done.ok) { toasts.error(done.problem); return; }
  if (done.value.ended) { toasts.ok('ChatGPT plan disconnected'); } else {
    toasts.push({ tone: 'warn', title: 'Disconnected here', body: 'ChatGPT couldn’t confirm it. You can also remove fnloom in ChatGPT’s settings.' });
  }
}
</script>

<template>
  <UiCard
    v-if="view.offered" title="Your ChatGPT plan" data-testid="chatgpt-plan-card"
    subtitle="Chat with OpenAI’s models on your ChatGPT Plus or Pro plan instead of paying per token. Its models appear in your model picker, and only yours."
  >
    <template v-if="waiting">
      <p class="text" data-testid="chatgpt-waiting">
        Sign in on the ChatGPT page that opened, and allow fnloom to use your plan.
        <a :href="waiting.url" target="_blank" rel="noopener noreferrer" data-testid="chatgpt-link">Open it again</a>
      </p>
      <form class="paste" @submit.prevent="finish">
        <UiInput
          v-model="address" label="Did it end on a page that can’t load?" placeholder="http://127.0.0.1:…" data-testid="chatgpt-address"
          hint="That’s normal when fnloom runs on another computer. Copy that page’s whole address and paste it here."
        />
        <UiButton type="submit" :disabled="address.trim() === ''" :loading="plan.finishing.busy.value" data-testid="chatgpt-finish">Finish</UiButton>
      </form>
    </template>
    <template v-else-if="connected">
      <p class="text">
        <UiBadge tone="ok">Connected</UiBadge>
        <span class="email">{{ view.email }}</span>
      </p>
      <p class="text dim" data-testid="chatgpt-models">
        {{ view.models.length === 0 ? 'ChatGPT lists no models for this plan right now.' : `Pick one in a chat: ${view.models.join(', ')}.` }}
      </p>
      <p class="text dim">Scheduled and background work on these models uses your plan too.</p>
    </template>
    <UiBanner v-else-if="view.problem" tone="warn" data-testid="chatgpt-ended">{{ view.problem }}</UiBanner>
    <UiBanner v-if="plan.problem.value !== ''" tone="danger" data-testid="chatgpt-problem">{{ plan.problem.value }}</UiBanner>
    <UiBanner v-for="task in [plan.starting, plan.finishing]" v-show="task.problem.value !== ''" :key="task === plan.starting ? 'start' : 'finish'" tone="danger">{{ task.problem.value }}</UiBanner>
    <template #footer>
      <UiButton v-if="waiting" variant="ghost" data-testid="chatgpt-cancel" @click="plan.cancel()">Cancel</UiButton>
      <template v-else-if="connected">
        <a class="usage" :href="CHATGPT_USAGE_PAGE" target="_blank" rel="noopener noreferrer" data-testid="chatgpt-usage">Manage usage</a>
        <UiButton :loading="plan.disconnecting.busy.value" data-testid="chatgpt-disconnect" @click="disconnect">Disconnect</UiButton>
      </template>
      <template v-else>
        <UiButton v-if="view.email" variant="ghost" data-testid="chatgpt-other" @click="connect(true)">Use another account</UiButton>
        <UiButton variant="primary" :loading="plan.starting.busy.value" data-testid="chatgpt-connect" @click="connect()">Continue with ChatGPT</UiButton>
      </template>
    </template>
  </UiCard>
</template>

<style scoped>
.text { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); margin: 0 0 var(--space-3); overflow-wrap: anywhere; }
.text a, .usage { color: var(--accent); text-decoration: none; }
.text a:hover, .usage:hover { text-decoration: underline; }
.usage { margin-right: auto; font-size: var(--text-sm); }
.dim { color: var(--text-dim); font-size: var(--text-sm); }
.email { min-width: 0; }
.paste { display: grid; gap: var(--space-3); justify-items: start; margin-bottom: var(--space-3); }
.paste > :first-child { width: 100%; }
</style>
