<script setup lang="ts">
/**
 * Settings › Connections › Webhooks: a person's own inbound webhook endpoints, when the admin lets people make them; for
 * an admin, the way to the admin page where every endpoint is. Nothing shows for someone who may not make endpoints
 * (or when the hub can't say).
 */
import type { WebhookRules } from '@fnloom/core';
import { onMounted, shallowRef } from 'vue';
import { RouterLink } from 'vue-router';
import { links } from '../../app/routes.ts';
import { UiCard } from '../../ui/index.ts';
import { useEventsApi } from './api.ts';
import WebhookEndpoints from './WebhookEndpoints.vue';

const api = useEventsApi();
const rules = shallowRef<WebhookRules | undefined>(undefined);
onMounted(() => { void api.webhookRules.call({}).then((value) => { rules.value = value; }, () => undefined); });
</script>

<template>
  <UiCard v-if="rules?.admin" title="Webhooks" data-testid="webhooks-settings">
    <p class="note">Secret URLs outside services call to start your hooks. <RouterLink :to="links.adminWebhooks()">Manage every webhook</RouterLink>.</p>
  </UiCard>
  <UiCard v-else-if="rules?.mayMake" title="Webhooks" data-testid="webhooks-settings">
    <p class="note">Secret URLs that outside services (GitHub, Stripe, …) call. Each call is an event only you hear, so one of your hooks can react to it.</p>
    <WebhookEndpoints />
  </UiCard>
</template>

<style scoped>
.note { margin: 0 0 var(--space-3); color: var(--text-dim); font-size: var(--text-sm); }
.note:last-child { margin-bottom: 0; }
</style>
