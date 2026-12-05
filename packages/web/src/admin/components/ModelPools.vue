<script setup lang="ts">
/**
 * The model pools (Admin › Models › Pools): each model served by two or more instances of one system, the roles that
 * use it, and each instance with where it runs, the calls running and answered, and whether it is left out after a
 * failure and when it is tried again.
 */
import type { ModelPoolView, ModelRoleView } from '@fnloom/core';
import { UiBadge } from '../../ui/index.ts';
import { memberState, memberWhere, memberWork, poolRoles, poolText, poolTrouble } from '../logic/pools.ts';

const props = defineProps<{ pools: readonly ModelPoolView[]; roles: readonly ModelRoleView[]; now: number }>();
</script>

<template>
  <section class="pools" data-testid="model-pools">
    <header>
      <h3>Pools</h3>
      <p class="dim">
        A model served by two or more instances of one system (the same model at the same build, such as Ollama on two machines) is one model to the hub.
        Chats, decisions and picture descriptions are spread over its instances, the least busy first, and a call that fails on one moves to another before anything comes back.
        An instance that fails is left out for a while, then tried again with one call.
      </p>
    </header>
    <p v-if="props.pools.length === 0" class="dim" data-testid="model-pools-empty">
      No model is served by more than one instance now. Connect another instance of a system (another Ollama with the same model) and its models pool here.
    </p>
    <article v-for="pool in props.pools" :key="`${pool.pool}@${pool.version ?? ''}`" class="pool" :data-testid="`model-pool-${pool.pool}`">
      <h4>
        {{ pool.name ?? pool.model }} <code class="dim">{{ pool.pool }}</code>
        <UiBadge :tone="poolTrouble(pool) ? 'warn' : 'ok'">{{ poolTrouble(pool) ? 'Instance left out' : 'All instances up' }}</UiBadge>
        <UiBadge v-for="role in poolRoles(pool, props.roles)" :key="role" tone="accent">{{ role }}</UiBadge>
      </h4>
      <p class="dim">{{ poolText(pool) }}</p>
      <ul>
        <li v-for="member in pool.members" :key="member.provider" :data-testid="`pool-member-${member.provider}`" :data-state="member.state">
          <code>{{ member.provider }}</code>
          <span>{{ memberState(member, props.now) }}</span>
          <span class="dim">{{ memberWork(member) }}</span>
          <span v-if="memberWhere(member)" class="dim">{{ memberWhere(member) }}</span>
          <span v-if="member.lastError" class="error">Last failure: {{ member.lastError }}</span>
        </li>
      </ul>
    </article>
  </section>
</template>

<style scoped>
.pools { display: grid; gap: var(--space-3); padding: var(--space-4); border: 1px solid var(--border); border-radius: var(--radius-lg); background: var(--surface); }
.pools h3 { margin: 0 0 var(--space-1); }
.pools p { margin: 0; }
.pool { display: grid; gap: var(--space-1); padding-top: var(--space-3); border-top: 1px solid var(--border); }
.pool h4 { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); margin: 0; font-size: var(--text-sm); }
.pool ul { margin: 0; padding-left: var(--space-4); display: grid; gap: var(--space-2); font-size: var(--text-sm); }
.pool li { display: flex; flex-wrap: wrap; gap: var(--space-1) var(--space-3); }
.dim { color: var(--text-dim); }
.error { color: var(--danger); }
</style>
