<script setup lang="ts">
/**
 * Admin › Vault (`/admin/vault`): every entry on the hub, those waiting for a value first, with whose value each takes,
 * how it is set (the hub's, groups', how many people have their own), what needs it and when it was last used. An entry
 * opens on its own page, where an admin sets a shared secret, changes its rules and hosts, reads its audit and reveals.
 */
import AppPage from '../../app/AppPage.vue';
import VaultListPanel from '../../vault/components/VaultListPanel.vue';
</script>

<template>
  <AppPage title="Vault" guide="privacy" description="Every named value fns can need. Admins set shared secrets, choose who may use each, and the hosts a secret may be sent to.">
    <VaultListPanel admin />
  </AppPage>
</template>
