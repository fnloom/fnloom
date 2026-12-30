<script setup lang="ts">
/**
 * Admin › Events › Webhooks (`/admin/events/webhooks`): every inbound webhook endpoint on the hub, by whose it is, with
 * its calls; making one for yourself or for someone; and the link to who else may make their own (Events settings).
 */
import { RouterLink } from 'vue-router';
import AppPage from '../../app/AppPage.vue';
import { links } from '../../app/routes.ts';
import WebhookEndpoints from '../../components/events/WebhookEndpoints.vue';
</script>

<template>
  <AppPage title="Webhooks" description="Secret URLs that outside services (GitHub, Stripe, …) call. Each call becomes an event a hook can react to." width="readable">
    <WebhookEndpoints />
    <p class="note">
      Who else may make their own: <RouterLink :to="links.adminEventSettings()">Events settings</RouterLink>.
      Calls show in the <RouterLink :to="links.adminEventLog({ event: 'hub/webhook.received' })">event log</RouterLink>.
    </p>
  </AppPage>
</template>

<style scoped>
.note { margin: var(--space-4) 0 0; color: var(--text-dim); font-size: var(--text-sm); }
</style>
