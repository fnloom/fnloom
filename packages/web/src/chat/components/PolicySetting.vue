<script setup lang="ts">
/**
 * One chat setting as the person's admin policy says to draw it (`core/chat-settings.ts`): not at all when it is
 * hidden; its controls disabled, with "Set by your admin" under them, when it is locked; as it is otherwise. Every
 * setting in the chat settings panel goes through this, so the policy needs no code per setting.
 */
import { LOCKED_NOTE, settingState, type ChatPolicyView, type ChatSettingKey } from '@fnloom/core';
import { computed } from 'vue';
import { UiIcon } from '../../ui/index.ts';

const props = defineProps<{ setting: ChatSettingKey; policy: ChatPolicyView | undefined }>();
const state = computed(() => settingState(props.policy, props.setting));
</script>

<template>
  <fieldset v-if="!state.hidden" class="policy-setting" :disabled="state.locked" :data-setting="setting" :data-locked="state.locked ? 'true' : undefined">
    <slot :locked="state.locked" />
    <p v-if="state.locked" class="locked" data-testid="setting-locked"><UiIcon name="shield" :size="14" />{{ LOCKED_NOTE }}</p>
  </fieldset>
</template>

<style scoped>
.policy-setting { display: grid; gap: var(--space-2); min-width: 0; margin: 0; padding: 0; border: 0; }
.policy-setting:disabled { opacity: 0.85; }
.locked { display: inline-flex; align-items: center; gap: var(--space-1); margin: 0; color: var(--text-faint); font-size: var(--text-xs); }
</style>
