<script setup lang="ts">
/**
 * A message's action bar, kept to one short row (at most five buttons, so it fits a phone on one line). Inline: copy
 * (the icon turns into a check), then on a person's message edit, and on an answer continue or retry (whichever the
 * turn offers) and the helpful / not helpful votes. Everything else the message offers (reply, undo, branch, details,
 * the run tree, the crawl, copy link) sits in a "More" menu at the end, in `messageActions` order; when only one action
 * would go in that menu it shows inline instead. Copy link chosen from the menu flashes the More button as a check.
 * The bar shows on hover and keyboard focus on desktop, on touch through the message's "more" tap, and stays shown
 * while its menu is open; it sits in the message's margin row so it never covers the text.
 */
import { computed, onBeforeUnmount, ref } from 'vue';
import { UiIconButton, UiMenu, type IconName, type MenuItem } from '../../ui/index.ts';
import type { MessageAction } from './types.ts';

/** Each action's icon, its inline label (the button's name) and, for the menu, a short label and a longer `about`. */
const ACTIONS = {
  copy: { icon: 'copy', label: 'Copy' },
  reply: { icon: 'reply', label: 'Reply' },
  edit: { icon: 'edit', label: 'Edit and resend' },
  continue: { icon: 'play', label: 'Continue where the agent stopped', short: 'Continue' },
  retry: { icon: 'refresh', label: 'Retry', about: 'Undo this turn and send its question again' },
  undo: { icon: 'undo', label: 'Undo this turn' },
  branch: { icon: 'branch', label: 'Branch from here: a new chat with everything up to this answer', short: 'Branch from here', about: 'A new chat with everything up to this answer; this chat stays as it is' },
  details: { icon: 'info', label: 'Details' },
  tree: { icon: 'tree', label: 'Run tree' },
  link: { icon: 'link', label: 'Copy link', about: 'Copy a link straight to this message' },
  crawl: { icon: 'search', label: 'Show the crawl', about: 'The context searches and crawl this answer used' },
  helpful: { icon: 'thumbs-up', label: 'Helpful' },
  unhelpful: { icon: 'thumbs-down', label: 'Not helpful: show the context it used in Review', short: 'Not helpful' },
} as const satisfies Record<MessageAction, { icon: IconName; label: string; short?: string; about?: string }>;

/** The actions that stay in the row; the rest go in the More menu. */
const INLINE: ReadonlySet<MessageAction> = new Set(['copy', 'edit', 'continue', 'retry', 'helpful', 'unhelpful']);

const props = defineProps<{ actions: readonly MessageAction[] }>();
const emit = defineEmits<{ action: [action: MessageAction] }>();
const flashing = ref<MessageAction | undefined>(undefined);
let timer: ReturnType<typeof setTimeout> | undefined;

/** The row and the menu: retry goes in the menu when continue is offered too, and a menu of one shows inline. */
const split = computed((): { inline: readonly MessageAction[]; menu: readonly MessageAction[] } => {
  const both = props.actions.includes('continue');
  const inline = props.actions.filter((action) => INLINE.has(action) && !(action === 'retry' && both));
  const menu = props.actions.filter((action) => !inline.includes(action));
  return menu.length === 1 ? { inline: props.actions, menu: [] } : { inline, menu };
});

const shown = computed(() => split.value.inline.map((action) => ({
  action, ...ACTIONS[action],
  ...(flashing.value === action ? { icon: 'check' as const, label: action === 'link' ? 'Link copied' : 'Copied' } : {}),
})));

const overflow = computed<MenuItem<MessageAction>[]>(() => split.value.menu.map((action) => {
  const item: { icon: IconName; label: string; short?: string; about?: string } = ACTIONS[action];
  return { value: action, icon: item.icon, label: item.short ?? item.label, ...(item.about === undefined ? {} : { about: item.about }) };
}));

/** The More button turns into a check while a link copied from its menu is fresh. */
const moreFlash = computed(() => flashing.value !== undefined && split.value.menu.includes(flashing.value));

function run(action: MessageAction): void {
  emit('action', action);
  if (action === 'copy' || action === 'link') {
    flashing.value = action;
    clearTimeout(timer);
    timer = setTimeout(() => { flashing.value = undefined; }, 1_500);
  }
}

onBeforeUnmount(() => { clearTimeout(timer); });
</script>

<template>
  <div class="msg-actions" role="toolbar" aria-label="Message actions" data-testid="msg-actions">
    <UiIconButton v-for="item in shown" :key="item.action" size="sm" :icon="item.icon" :label="item.label" :data-action="item.action" @click="run(item.action)" />
    <UiMenu v-if="overflow.length > 0" :items="overflow" label="More message actions" item-attr="data-action" @select="run">
      <template #opener="{ toggle, attrs }">
        <UiIconButton
          size="sm" :icon="moreFlash ? 'check' : 'more'" :label="moreFlash ? 'Link copied' : 'More'" v-bind="attrs" data-testid="msg-more" @click="toggle"
        />
      </template>
    </UiMenu>
  </div>
</template>

<style scoped>
.msg-actions { display: inline-flex; flex-wrap: nowrap; gap: 2px; }
/* the bar stays shown while its menu is open, though the pointer or focus moved into the menu */
.msg-actions:has([aria-expanded='true']) { opacity: 1; }
</style>
