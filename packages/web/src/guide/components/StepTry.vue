<script setup lang="ts">
/**
 * The "Try it" step: first messages to send, each opening a new chat with the message written in its box, ready to send
 * or change. They use what every hub has (the agent, context, fns), so they work before anything else is added.
 */
import { useRouter } from 'vue-router';
import { links } from '../../app/routes.ts';
import { useStores } from '../../state/stores.ts';
import { UiButton } from '../../ui/index.ts';
import { FIRST_CHATS } from '../logic/try.ts';

const { chat, guide } = useStores();
const router = useRouter();

async function open(title: string, message: string): Promise<void> {
  const id = await chat.sessions.create({ title });
  if (id === undefined) { return; }
  chat.composer(id).text.value = message;
  void guide.load(true);
  await router.push(links.session(id));
}
</script>

<template>
  <ul class="tries" data-testid="guide-try">
    <li v-for="one in FIRST_CHATS" :key="one.title" class="try">
      <div class="text">
        <p class="title">{{ one.title }}</p>
        <p class="message">“{{ one.message }}”</p>
        <p class="dim">{{ one.shows }}</p>
      </div>
      <UiButton size="sm" icon="chat" :loading="chat.sessions.creating.value" data-testid="guide-try-open" @click="open(one.title, one.message)">Open in a chat</UiButton>
    </li>
  </ul>
</template>

<style scoped>
.tries { display: grid; gap: var(--space-2); margin: 0; padding: 0; list-style: none; }
.try { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--space-3); padding: var(--space-3); border: 1px solid var(--border); border-radius: var(--radius); background: var(--surface); }
.text { flex: 1 1 16rem; min-width: 0; }
.title { margin: 0; font-weight: var(--weight-medium); }
.message { margin: var(--space-1) 0 0; }
.dim { margin: var(--space-1) 0 0; color: var(--text-dim); font-size: var(--text-sm); }
</style>
