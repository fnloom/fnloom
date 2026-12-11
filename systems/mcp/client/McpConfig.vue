<script setup lang="ts">
/**
 * One MCP server's config page, drawn with the SDK's config kit: its name; how the hub reaches it (a web address, or
 * a command on this machine with its arguments and sealed environment variables); how it signs in (none, a browser
 * sign-in, a token or headers, one for everyone or each person their own), secrets sealed; a Test connection that
 * connects with what is typed and lists the server's tools; which calls wait for approval; and under Advanced what it
 * mirrors and its limits. It edits the servers page's draft (`McpServerDraft`) and hands the config back with
 * `change`, kept secrets as `SECRET_KEPT`. The page saves.
 */
import { Json } from '@fnloom/core';
import type { ConfigViewOf } from '@fnloom/sdk';
import {
  ConfigAdvanced, ConfigCheck, ConfigChoice, ConfigField, ConfigNumber, ConfigPage, ConfigSecret, ConfigSection, ConfigStart, ConfigText, ConfigToggle,
} from '@fnloom/sdk/client-ui';
import { problemAt, useConfigParts, type AuthDraft, type CheckOutcome, type PairRow } from '@fnloom/sdk/client-ui/state';
import { computed, ref, watch } from 'vue';
import type { ServerTest } from '../shared/shapes.ts';
import type { mcp } from '../shared/index.ts';
import { APPROVAL_OPTIONS, AUTH_OPTIONS, draftOf, draftValue, mcpProblems, PER_OPTIONS, secretOf, testOutcome, TRANSPORT_OPTIONS, withSecret } from './config.ts';
import ConfigRows from './ConfigRows.vue';
import type { McpServerDraft, McpTransportType } from './logic.ts';

const props = defineProps<ConfigViewOf<typeof mcp>>();
const { ChipInput, Badge } = useConfigParts();

/** The saved config as JSON (kept secrets as `SECRET_KEPT`, which its own type doesn't allow). */
const asJson = (value: unknown): Json | undefined => (value === undefined ? undefined : Json.safeParse(value).data);
const firstRun = props.config === undefined;

// ── the draft: the servers page's, edited here; the page's value follows it, and a value from outside (Discard) resets it ──
const draft = ref<McpServerDraft>(draftOf(asJson(props.config)));
let sent = JSON.stringify(props.config ?? null);
watch(() => props.config, (value) => {
  const text = JSON.stringify(value ?? null);
  if (text !== sent) { sent = text; draft.value = draftOf(asJson(value)); }
});
function edit(patch: Partial<McpServerDraft>): void {
  draft.value = { ...draft.value, ...patch };
  const value = draftValue(draft.value);
  sent = JSON.stringify(value);
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- the config with kept secrets as SECRET_KEPT, which the hub reads as "keep"
  props.change(value as unknown as NonNullable<typeof props.config>);
}
function editAuth(patch: Partial<AuthDraft>): void {
  edit({ auth: { ...draft.value.auth, ...patch } });
}

const own = computed(() => mcpProblems(draft.value));
const at = (path: string): string => problemAt(own.value, path);

// ── fields ──
const field = <K extends keyof McpServerDraft>(key: K) => computed({ get: () => draft.value[key], set: (next: McpServerDraft[K]) => { edit({ [key]: next }); } });
const label = field('label');
const description = field('description');
const url = field('url');
const command = field('command');
const args = field('args');
const cwd = field('cwd');
const trusted = field('trusted');
const prompts = field('prompts');
const resources = field('resources');
const transport = computed({ get: (): string => draft.value.transport, set: (next: string) => { if (next === 'http' || next === 'sse' || next === 'stdio') { edit({ transport: next satisfies McpTransportType }); } } });
const approval = computed({ get: (): string => draft.value.approval, set: (next: string) => { if (next === 'writes' || next === 'always' || next === 'never') { edit({ approval: next }); } } });
const env = computed({ get: () => draft.value.env, set: (rows: readonly PairRow[]) => { edit({ env: rows }); } });
const authKind = computed({ get: (): string => draft.value.auth.kind, set: (next: string) => { if (next === 'none' || next === 'bearer' || next === 'headers' || next === 'oauth') { editAuth({ kind: next }); } } });
const authPer = computed({ get: (): string => draft.value.auth.per, set: (next: string) => { if (next === 'shared' || next === 'person') { editAuth({ per: next }); } } });
const token = computed({ get: () => secretOf(draft.value.auth, 'token'), set: (next: string | undefined) => { edit({ auth: withSecret(draft.value.auth, 'token', next) }); } });
const clientSecret = computed({ get: () => secretOf(draft.value.auth, 'clientSecret'), set: (next: string | undefined) => { edit({ auth: withSecret(draft.value.auth, 'clientSecret', next) }); } });
const clientId = computed({ get: () => draft.value.auth.clientId, set: (next: string) => { editAuth({ clientId: next }); } });
const scopes = computed({ get: () => draft.value.auth.scopes, set: (next: readonly string[]) => { editAuth({ scopes: next }); } });
const headers = computed({ get: () => draft.value.auth.headers, set: (rows: readonly PairRow[]) => { editAuth({ headers: rows }); } });
const sharedAuth = computed(() => draft.value.auth.per === 'shared');
const headerValuesKept = computed(() => sharedAuth.value && draft.value.auth.kept.includes('values'));
function replaceHeaderValues(): void {
  editAuth({ kept: draft.value.auth.kept.filter((kept) => kept !== 'values'), headers: draft.value.auth.headers.map((row) => ({ ...row, value: '' })) });
}
const maxTools = computed({ get: () => (draft.value.maxTools.trim() === '' ? undefined : Number(draft.value.maxTools)), set: (next: number | undefined) => { edit({ maxTools: next === undefined ? '' : String(next) }); } });
const timeout = computed({ get: () => (draft.value.timeout.trim() === '' ? undefined : Number(draft.value.timeout) * 1000), set: (ms: number | undefined) => { edit({ timeout: ms === undefined ? '' : String(ms / 1000) }); } });
const readText = (text: string): string | undefined => (text === '' ? undefined : text);

// ── Test connection, answered by the instance with what is typed ──
const tested = ref<ServerTest | undefined>(undefined);
const canTest = computed(() => Object.keys(own.value).length === 0);
async function test(): Promise<CheckOutcome> {
  tested.value = undefined;
  tested.value = await props.system.send.test_server({ config: draftValue(draft.value) }).result;
  return testOutcome(tested.value);
}
const advancedOpen = ref(!firstRun && (!draft.value.prompts || !draft.value.resources || draft.value.cwd !== '' || draft.value.maxTools !== '200' || draft.value.timeout !== '120'));
</script>

<template>
  <ConfigPage :problems="own" testid="mcp-config">
    <ConfigStart
      v-if="firstRun" title="Start here: connect an MCP server"
      body="An MCP server gives the chat tools from another service: an issue tracker, GitHub, a database. This page sets up one server; each server you add is set up on its own."
      :steps="['Name it, and say how to reach it: the address or the command its docs give.', 'Say how it signs in, if it needs to.', 'Test the connection: it lists the tools the chat will get. Then Save.']"
    />

    <ConfigSection title="Server" about="What people see it called." icon="layers" testid="mcp-server">
      <ConfigText v-model="label" label="Name" placeholder="Linear" required :problem="at('label')" help="Shown on its tools and in the MCP servers list." testid="mcp-label" />
      <ConfigText v-model="description" label="What it is for" placeholder="Our team’s issues and projects" help="Optional: a line for the people who use it." testid="mcp-description" />
    </ConfigSection>

    <ConfigSection title="Connection" about="How fnloom reaches it." icon="link" testid="mcp-connection">
      <ConfigChoice v-model="transport" label="It runs" :options="TRANSPORT_OPTIONS" look="cards" testid="mcp-transport" />
      <ConfigText
        v-if="transport !== 'stdio'" v-model="url" label="Address" type="url" mono placeholder="https://mcp.example.com/mcp" required :problem="at('transport.url')"
        help="As the service’s docs give it, often ending in /mcp (or /sse)." testid="mcp-url"
      />
      <template v-else>
        <ConfigText
          v-model="command" label="Command" mono placeholder="npx" required :problem="at('transport.command')"
          help="The program that starts it: npx, uvx, docker, or a full path." testid="mcp-command"
        />
        <ConfigField label="Arguments" help="What follows the command, one at a time, in order (Enter adds one)." stack testid="mcp-args">
          <component :is="ChipInput" v-model="args" label="Arguments" placeholder="-y @modelcontextprotocol/server-github" :read="readText" refusal="Type an argument." />
        </ConfigField>
        <ConfigField
          label="Environment variables" help="Its keys and settings, such as GITHUB_TOKEN. Sealed when saved; the values are never shown again." :problem="at('transport.env')"
          stack testid="mcp-env"
        >
          <ConfigRows
            v-model:rows="env" label="Environment variables" name-placeholder="GITHUB_TOKEN" value-placeholder="Its value" :kept="draft.envKept" add-label="Add a variable"
            testid="mcp-env-rows" @replace="edit({ envKept: false, env: [] })"
          />
        </ConfigField>
      </template>
    </ConfigSection>

    <ConfigSection title="Sign-in" about="How it knows who is calling." icon="key" testid="mcp-sign-in">
      <p v-if="transport === 'stdio'" class="note">A command signs in with its environment variables (under Connection), so there is nothing to set here.</p>
      <template v-else>
        <ConfigChoice v-model="authKind" label="It signs in with" :options="AUTH_OPTIONS" look="cards" testid="mcp-auth-kind" />
        <ConfigChoice v-if="authKind !== 'none'" v-model="authPer" label="Whose sign-in" :options="PER_OPTIONS" look="cards" testid="mcp-auth-per" />
        <ConfigSecret v-if="authKind === 'bearer' && sharedAuth" v-model="token" label="Token" required :problem="at('auth.token')" placeholder="Paste the token" testid="mcp-token" />
        <ConfigField
          v-if="authKind === 'headers'" label="Headers" :problem="at('auth.names') || at('auth.values')" stack testid="mcp-headers"
          :help="sharedAuth ? 'Each header and its value. The values are sealed when saved.' : 'Only the names: each person types their own values when they sign in.'"
        >
          <ConfigRows
            v-model:rows="headers" label="Headers" name-placeholder="X-Api-Key" value-placeholder="Its value" :names-only="!sharedAuth" :kept="headerValuesKept"
            :kept-names="headers.map((row) => row.name)" add-label="Add a header" testid="mcp-header-rows" @replace="replaceHeaderValues"
          />
        </ConfigField>
        <template v-if="authKind === 'oauth'">
          <p class="note">{{ sharedAuth ? 'After saving, an admin signs in once on the MCP sign-ins page; everyone uses that sign-in.' : 'After saving, each person signs in with their own account on the MCP sign-ins page.' }}</p>
          <ConfigField label="Scopes" help="What to ask for. Leave empty: what the server says it supports." stack testid="mcp-scopes">
            <component :is="ChipInput" v-model="scopes" label="Scopes" placeholder="read write" :read="readText" refusal="Type a scope." />
          </ConfigField>
          <ConfigText
            v-model="clientId" label="Client ID" mono placeholder="Registers itself" :problem="at('auth.clientId')"
            help="Only if the service gave you one; left empty, fnloom registers itself with the server." testid="mcp-client-id"
          />
          <ConfigSecret v-if="clientId.trim() !== ''" v-model="clientSecret" label="Client secret" help="Only for a client that has one." placeholder="Leave empty if none" testid="mcp-client-secret" />
        </template>
      </template>
    </ConfigSection>

    <ConfigSection title="Try it" about="Connects with what is typed above, before you save, and lists what the chat will get." icon="refresh" testid="mcp-try">
      <ConfigCheck :run="test" label="Test connection" :disabled="!canTest" wait-for="Fix the settings above first." testid="mcp-test" />
      <div v-if="tested !== undefined && tested.tools.length > 0" class="tools" data-testid="mcp-tools">
        <span class="lead">Its tools{{ tested.toolCount > tested.tools.length ? ` (the first ${tested.tools.length} of ${tested.toolCount})` : '' }}</span>
        <ul>
          <li v-for="tool in tested.tools" :key="tool.name">
            <span class="tool-name"><code>{{ tool.name }}</code><component :is="Badge" v-if="tool.readOnly === true" tone="neutral">reads only</component></span>
            <span v-if="tool.description" class="dim">{{ tool.description }}</span>
          </li>
        </ul>
      </div>
    </ConfigSection>

    <ConfigSection title="Approvals" about="Which of its tool calls wait for someone to say yes." icon="shield" testid="mcp-approvals">
      <ConfigChoice v-model="approval" label="Ask before" :options="APPROVAL_OPTIONS" look="cards" testid="mcp-approval" />
      <ConfigToggle
        v-model="trusted" label="Trust its read-only marks" testid="mcp-trusted"
        :help="trusted ? 'Tools the server marks as only reading run without asking. Only for a server you trust.' : 'What the server says about its own tools is not relied on: every tool counts as one that changes things.'"
      />
    </ConfigSection>

    <ConfigAdvanced v-model:open="advancedOpen" summary="What it brings in besides tools, how many tools, how long a call may take, and where a command runs." testid="mcp-advanced">
      <ConfigToggle v-model="prompts" label="Its prompts as /commands" help="Each prompt the server offers becomes a /command in the chat." testid="mcp-prompts" />
      <ConfigToggle v-model="resources" label="Its resources" help="Files and data the server offers show under Resources." testid="mcp-resources" />
      <ConfigNumber v-model="maxTools" label="Most tools" help="Tools past this many are left out (and the server’s status says so)." suffix="tools" :fallback="200" :min="1" :max="1000" :problem="at('maxTools')" testid="mcp-max-tools" />
      <ConfigNumber v-model="timeout" label="A call may take" kind="duration" :fallback="120000" :min="1000" :problem="at('timeout')" testid="mcp-timeout" />
      <ConfigText v-if="transport === 'stdio'" v-model="cwd" label="Folder it runs in" mono placeholder="The MCP system’s own" help="Optional: the folder the command starts in." testid="mcp-cwd" />
    </ConfigAdvanced>
  </ConfigPage>
</template>

<style scoped>
.note { margin: 0; color: var(--text-dim); font-size: var(--text-sm); }
.tools { display: grid; gap: var(--space-2); }
.tools ul { display: grid; gap: var(--space-2); margin: 0; padding: 0; list-style: none; }
.tools li { display: grid; gap: 2px; padding: var(--space-2) var(--space-3); border: 1px solid var(--border); border-radius: var(--radius); background: var(--surface-2); min-width: 0; }
.tool-name { display: inline-flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); }
.tool-name code { font-family: var(--font-mono); font-size: var(--text-sm); overflow-wrap: anywhere; }
.lead { font-size: var(--text-sm); font-weight: var(--weight-medium); }
.dim { color: var(--text-dim); font-size: var(--text-sm); }
</style>
