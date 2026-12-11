<script setup lang="ts">
/**
 * The Vault for each person (`/vault`): the entries they may use, what waits for their own value, their own values
 * (set, replace, clear, reveal), and the entries they declared. A secret's value is never shown here: only whether it
 * is set, and its last four.
 */
import AppPage from '../app/AppPage.vue';
import VaultListPanel from '../vault/components/VaultListPanel.vue';
</script>

<template>
  <AppPage title="Vault" guide="privacy" description="Named values your fns need, such as API keys and account ids. Secrets are sealed: fns and chats use them without seeing them." keep-title>
    <VaultListPanel />
  </AppPage>
</template>
