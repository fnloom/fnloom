<script setup lang="ts">
/**
 * The reply page of a chat notice (`/reply?n=<id>`, `hub/notify_me`): a push's Reply button, or a tap on a notice that
 * takes an answer (an iPhone shows no buttons), opens it. It shows the notice, its buttons and, when it takes a reply,
 * one text box; what the person sends goes into the notice's chat as their message, marked "via notification". It uses
 * the person's own sign-in. A notice answered already, expired, or whose answers an admin turned off says so, with the
 * chat to answer in instead.
 */
import { NOTIFY_ME_REPLY_MAX, NotificationId } from '@fnloom/core';
import { computed, ref, watch } from 'vue';
import { RouterLink, useRoute } from 'vue-router';
import AppPage from '../app/AppPage.vue';
import { links } from '../app/routes.ts';
import { REPLY_KEY } from '../state/notice-push.ts';
import { useStores } from '../state/stores.ts';
import { UiBanner, UiButton, UiCard, UiSkeleton, UiTextarea } from '../ui/index.ts';

const { notices, toasts } = useStores();
const route = useRoute();
const id = computed(() => NotificationId.safeParse(route.query[REPLY_KEY]).data);
const view = computed(() => notices.reply.value.value);
const text = ref('');
/** Where the answer went, once sent. */
const sent = ref<{ session: string; what: string } | undefined>(undefined);
const tooLong = computed(() => text.value.length > NOTIFY_ME_REPLY_MAX);

watch(id, (value) => { sent.value = undefined; text.value = ''; if (value !== undefined) void notices.loadReply(value); }, { immediate: true });

async function answer(input: { action: string } | { reply: string }, what: string): Promise<void> {
  const notification = id.value;
  if (notification === undefined) return;
  const done = await notices.answer({ notification, ...input });
  if (done.ok) { sent.value = { session: done.value.session, what }; text.value = ''; } else toasts.error(done.problem);
}

function send(): void {
  const reply = text.value.trim();
  if (reply === '' || tooLong.value) return;
  void answer({ reply }, 'Your reply');
}
</script>

<template>
  <AppPage title="Reply" width="readable" description="Answer a notification from a chat: your answer goes into the chat as your message.">
    <UiBanner v-if="id === undefined" tone="danger" data-testid="reply-missing">This link names no notification.</UiBanner>
    <UiBanner v-else-if="notices.reply.problem.value !== ''" tone="danger" data-testid="reply-problem">{{ notices.reply.problem.value }}</UiBanner>
    <UiCard v-else-if="view === undefined" title="Loading…"><UiSkeleton shape="lines" :lines="3" /></UiCard>
    <UiCard v-else :title="view.title" :subtitle="`From the chat “${view.chat.title}”`" data-testid="reply-card">
      <p class="body" data-testid="reply-body">{{ view.body }}</p>
      <UiBanner v-if="sent" tone="ok" icon="success" data-testid="reply-sent">{{ sent.what }} went to “{{ view.chat.title }}”. Its agent answers there.</UiBanner>
      <UiBanner v-else-if="view.closed" tone="neutral" data-testid="reply-closed">{{ view.closed }}</UiBanner>
      <template v-else>
        <div v-if="view.actions.length > 0" class="actions">
          <UiButton
            v-for="action in view.actions" :key="action.id" variant="primary" :disabled="notices.answering.busy.value"
            :data-testid="`reply-action-${action.id}`" @click="answer({ action: action.id }, `“${action.title}”`)"
          >
            {{ action.title }}
          </UiButton>
        </div>
        <form v-if="view.reply" class="reply" @submit.prevent="send">
          <UiTextarea
            v-model="text" label="Your reply" :rows="3" :max-rows="8" placeholder="Write your answer…"
            :error="tooLong ? `At most ${NOTIFY_ME_REPLY_MAX} characters.` : ''" data-testid="reply-text"
          />
          <div class="send">
            <UiButton type="submit" variant="primary" icon="arrow-up" :loading="notices.answering.busy.value" :disabled="text.trim() === '' || tooLong" data-testid="reply-send">Send</UiButton>
          </div>
        </form>
      </template>
      <template #footer>
        <RouterLink class="chat-link" :to="links.session(view.chat.session)" data-testid="reply-open-chat">Open the chat</RouterLink>
      </template>
    </UiCard>
  </AppPage>
</template>

<style scoped>
.body { margin: 0 0 var(--space-4); color: var(--text); white-space: pre-wrap; overflow-wrap: anywhere; }
.actions { display: flex; flex-wrap: wrap; gap: var(--space-2); margin-bottom: var(--space-4); }
.reply { display: grid; gap: var(--space-2); }
.send { display: flex; justify-content: flex-end; }
.chat-link { font-size: var(--text-sm); }
</style>
