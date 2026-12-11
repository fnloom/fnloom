<script setup lang="ts">
/**
 * Connecting to an MCP by hand. "Connect a Claude Code session": what it does in one sentence, the `claude mcp add`
 * command and a `.mcp.json` (with a secret shown on this page, else a placeholder: the hub never shows a secret twice),
 * and a note that cloud sessions on claude.ai/code use the same address. "Session secrets": an extra secret for each
 * remote session, made with a label and shown once, listed with when it was made and last used, each revoked on its
 * own, so one session is cut off without rotating the main secret. "Try it" connects as a client would and lists the
 * tools.
 */
import type { HubMcpView, McpSessionSecretView } from '@fnloom/core';
import { computed, ref } from 'vue';
import { UiBanner, UiButton, UiCard, UiCodeBlock, UiInput, UiSkeleton, copyText, fullTime, relativeTime } from '../../ui/index.ts';
import { useNow } from '../../ui/now.ts';
import { connectSnippets, suggestedSecretLabel } from '../logic/mcps.ts';
import type { ProbeResult } from '../probe.ts';

const props = withDefaults(defineProps<{
  mcp: HubMcpView;
  /** A secret shown once on this page (the main one just made or rotated, or a new session secret), or ''. */
  secret?: string;
  /** Whose that secret is: a session secret's label, or '' for the main secret. */
  secretLabel?: string;
  /** The MCP's session secrets; undefined while they load. */
  secrets?: readonly McpSessionSecretView[] | undefined;
  secretsProblem?: string;
  issuing?: boolean;
  tried?: ProbeResult | undefined;
  trying?: boolean;
  problem?: string;
}>(), { secret: '', secretLabel: '', secrets: undefined, secretsProblem: '', issuing: false, tried: undefined, trying: false, problem: '' });
const emit = defineEmits<{ try: [secret: string]; copied: [what: string]; issue: [label: string]; revoke: [item: McpSessionSecretView] }>();

const now = useNow();
const typed = ref('');
const label = ref('');
const snippets = computed(() => connectSnippets(props.mcp, window.location.origin, props.secret === '' ? undefined : props.secret));
const placeholder = computed(() => suggestedSecretLabel(props.secrets?.length ?? 0));

async function copy(text: string, what: string): Promise<void> {
  if (await copyText(text)) { emit('copied', what); }
}

function issue(): void {
  emit('issue', label.value.trim() === '' ? placeholder.value : label.value.trim());
  label.value = '';
}
</script>

<template>
  <div class="connect" data-testid="mcp-connect">
    <UiCard title="Connect a Claude Code session" :subtitle="mcp.enabled ? '' : 'Turned off: it refuses every call.'" data-testid="mcp-connect-claude">
      <div class="steps">
        <p class="lead">Gives a Claude Code session on any machine the tools this MCP exposes; each call it makes is a run on this hub, with its approvals.</p>
        <div class="url">
          <code data-testid="mcp-url">{{ mcp.url }}</code>
          <UiButton size="sm" variant="ghost" icon="copy" @click="copy(mcp.url, 'Address')">Copy</UiButton>
        </div>
        <p class="step">Run this where the session runs:</p>
        <UiCodeBlock :code="snippets.claude" language="bash" data-testid="mcp-claude" />
        <p class="step">Or put this in the project’s <code>.mcp.json</code>:</p>
        <UiCodeBlock :code="snippets.json" language="json" data-testid="mcp-json" />
        <UiBanner v-if="secret === ''" tone="neutral" data-testid="mcp-connect-secret">
          Secrets are shown once. Make a new secret for the session below, then paste it where <code>&lt;secret&gt;</code> is.
        </UiBanner>
        <UiBanner v-else tone="ok" data-testid="mcp-connect-secret">
          These use {{ secretLabel === '' ? 'the main secret' : `the session secret “${secretLabel}”` }}, shown once on this page.
        </UiBanner>
        <p class="note" data-testid="mcp-connect-cloud">
          Cloud sessions on claude.ai/code use the same address, so this hub must be reachable from the internet. Give each one its own session secret.
        </p>
      </div>
    </UiCard>
    <UiCard
      title="Session secrets" subtitle="An extra secret for each remote session, so one can be cut off without rotating the main secret. Its calls run like the main secret’s, with its label on their runs."
      data-testid="mcp-session-secrets"
    >
      <form class="issue" @submit.prevent="issue">
        <UiInput v-model="label" label="Label" :placeholder="placeholder" hint="Which session it is for, like laptop or cloud session 12." data-testid="mcp-secret-label" />
        <UiButton type="submit" variant="primary" icon="key" :loading="issuing" data-testid="mcp-secret-new">New secret for one session</UiButton>
      </form>
      <UiBanner v-if="secretsProblem !== ''" tone="danger">{{ secretsProblem }}</UiBanner>
      <UiSkeleton v-else-if="secrets === undefined" shape="lines" :lines="2" />
      <p v-else-if="secrets.length === 0" class="note" data-testid="mcp-secrets-none">None yet: every client uses the main secret.</p>
      <ul v-else class="secrets" data-testid="mcp-secrets">
        <li v-for="item in secrets" :key="item.id" class="secret-row" :data-secret="item.label">
          <span class="secret-main">
            <span class="name">{{ item.label }}</span>
            <span class="dim">
              Made <time :title="fullTime(item.createdAt)">{{ relativeTime(item.createdAt, now) }}</time> ·
              <template v-if="item.lastUsedAt">last used <time :title="fullTime(item.lastUsedAt)">{{ relativeTime(item.lastUsedAt, now) }}</time></template>
              <template v-else>never used</template>
            </span>
          </span>
          <UiButton size="sm" variant="danger" icon="trash" :data-testid="`mcp-secret-revoke-${item.label}`" @click="emit('revoke', item)">Revoke</UiButton>
        </li>
      </ul>
    </UiCard>
    <UiCard title="Try it" subtitle="Connect as a client would and list its tools.">
      <form class="try" @submit.prevent="emit('try', typed)">
        <UiInput v-model="typed" type="password" label="Secret" :placeholder="secret === '' ? 'hmcp_…' : 'The one shown on this page'" autocomplete="off" data-testid="mcp-try-secret" />
        <UiButton type="submit" icon="play" :loading="trying" :disabled="typed.trim() === '' && secret === ''" data-testid="mcp-try">Try it</UiButton>
      </form>
      <UiBanner v-if="problem !== ''" tone="danger">{{ problem }}</UiBanner>
      <UiSkeleton v-if="trying && tried === undefined" shape="lines" :lines="3" />
      <div v-else-if="tried" class="tried" data-testid="mcp-tried">
        <p class="dim">{{ tried.server.name }} {{ tried.server.version }} answered with {{ tried.tools.length }} {{ tried.tools.length === 1 ? 'tool' : 'tools' }}.</p>
        <ul class="tools">
          <li v-for="tool in tried.tools" :key="tool.name"><code>{{ tool.name }}</code><span v-if="tool.description" class="dim"> {{ tool.description }}</span></li>
        </ul>
      </div>
    </UiCard>
  </div>
</template>

<style scoped>
.connect { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 420px), 1fr)); align-items: start; gap: var(--space-4); }
.steps { display: grid; gap: var(--space-3); min-width: 0; }
.lead { margin: 0; }
.step { margin: 0; font-size: var(--text-sm); font-weight: var(--weight-medium); }
.note { margin: 0; color: var(--text-dim); font-size: var(--text-sm); }
.url { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--space-2); }
.url code { min-width: 0; overflow-wrap: anywhere; }
.issue, .try { display: flex; flex-wrap: wrap; align-items: flex-end; gap: var(--space-2); }
.issue > :first-child, .try > :first-child { flex: 1 1 200px; }
.issue { margin-bottom: var(--space-3); }
.secrets { display: grid; margin: 0; padding: 0; border: 1px solid var(--border); border-radius: var(--radius); list-style: none; }
.secret-row { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--space-2); padding: var(--space-2) var(--space-3); }
.secret-row + .secret-row { border-top: 1px solid var(--border); }
.secret-main { display: grid; gap: 2px; min-width: 0; }
.name { font-weight: var(--weight-medium); overflow-wrap: anywhere; }
.tried { display: grid; gap: var(--space-2); }
.tools { display: grid; gap: var(--space-1); margin: 0; padding-left: var(--space-4); font-size: var(--text-sm); }
.dim { margin: 0; color: var(--text-dim); font-size: var(--text-sm); }
</style>
