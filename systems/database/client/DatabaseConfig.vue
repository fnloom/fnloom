<script setup lang="ts">
/**
 * The database system's config page, drawn with the SDK's config kit: what the database is called, how to reach it
 * (one kind at a time: a new SQLite file, an existing one, Postgres or SQL Server, each with only its own fields and a
 * Test connection that the instance answers), what the chat may do with it, who may use it, and under Advanced the
 * model that describes its tables. A first run says where to start. The page saves; this only hands the draft back.
 */
import { ActorId } from '@fnloom/core';
import type { ConfigViewOf } from '@fnloom/sdk';
import {
  ConfigAdvanced, ConfigCheck, ConfigChoice, ConfigNumber, ConfigPage, ConfigPeople, ConfigSecret, ConfigSection, ConfigStart, ConfigText, ConfigToggle,
} from '@fnloom/sdk/client-ui';
import { problemAt, problemsByPath, type CheckOutcome, type ConfigProblems } from '@fnloom/sdk/client-ui/state';
import { computed, ref, watch } from 'vue';
import type { database } from '../shared/index.ts';
import {
  AUDIENCE_OPTIONS, connectionOutcome, DATA_OPTIONS, databaseProblems, EMPTY_CONFIG, kindOf, KIND_OPTIONS, newConnection, SCHEMA_OPTIONS, trustsCertificate, untestable, withCaFile,
  type ConnectionKind, type ConnectionValue, type DatabaseConfigValue,
} from './config.ts';

const props = defineProps<ConfigViewOf<typeof database>>();

const config = computed((): DatabaseConfigValue => props.config ?? EMPTY_CONFIG);
function set(patch: Partial<DatabaseConfigValue>): void {
  props.change({ ...config.value, ...patch });
}

// ── problems: ours in words; a field shows the config type's where we say nothing ──
const typed = ref<ConfigProblems>({});
watch(config, async (value) => { typed.value = problemsByPath(await props.validate(value)); }, { immediate: true });
const own = computed(() => databaseProblems(config.value));
const at = (path: string): string => problemAt(own.value, path) || problemAt(typed.value, path);

// ── the connection: one kind at a time; what was typed for another kind is kept while the page is open ──
const connection = computed(() => config.value.connection);
const typedFor = new Map<ConnectionKind, ConnectionValue>();
const kind = computed({
  get: (): string => connection.value.kind,
  set: (next: string) => {
    const chosen = kindOf(next);
    if (chosen === undefined || chosen === connection.value.kind) { return; }
    typedFor.set(connection.value.kind, connection.value);
    set({ connection: typedFor.get(chosen) ?? newConnection(chosen) });
  },
});
function patch(fields: Record<string, unknown>): void {
  set({ connection: { ...connection.value, ...fields } });
}
const postgres = computed(() => (connection.value.kind === 'postgres' ? connection.value : undefined));
const sqlServer = computed(() => (connection.value.kind === 'sqlserver' ? connection.value : undefined));
const encrypt = computed({ get: () => sqlServer.value?.encrypt ?? true, set: (on: boolean) => { patch({ encrypt: on }); } });
// a server on this machine is taken as it is unless said otherwise; any other has its certificate checked
const trust = computed({ get: () => (sqlServer.value === undefined ? false : trustsCertificate(sqlServer.value)), set: (on: boolean) => { patch({ trustServerCertificate: on }); } });
const caFile = computed({
  get: () => sqlServer.value?.caFile ?? '',
  set: (text: string) => { if (sqlServer.value !== undefined) { set({ connection: withCaFile(sqlServer.value, text) }); } },
});

async function test(): Promise<CheckOutcome> {
  return connectionOutcome(await props.system.send.test_connection({ connection: connection.value }).result);
}
const waitFor = computed(() => untestable(connection.value));

// ── what the chat may do ──
const data = computed({ get: (): string => config.value.data, set: (next: string) => { set({ data: next === 'read-only' ? 'read-only' : 'read-write' }); } });
const schema = computed({ get: (): string => config.value.schema, set: (next: string) => { set({ schema: next === 'allowed' ? 'allowed' : 'none' }); } });

// ── who may use it ──
const visibility = computed({
  get: (): string => config.value.audience.visibility,
  set: (next: string) => { set({ audience: { ...config.value.audience, visibility: next === 'shared' || next === 'private' ? next : 'public' } }); },
});
const people = computed({
  get: () => config.value.audience.with,
  set: (ids: readonly string[]) => { set({ audience: { ...config.value.audience, with: ids.map((id) => ActorId.parse(id)) } }); },
});

// ── advanced: better table descriptions ──
const enrichOn = computed({ get: () => config.value.enrich.on, set: (on: boolean) => { set({ enrich: { ...config.value.enrich, on } }); } });
const enrichModel = computed({
  get: () => config.value.enrich.model ?? '',
  set: (text: string) => { const { model: _, ...rest } = config.value.enrich; set({ enrich: text.trim() === '' ? rest : { ...rest, model: text.trim() } }); },
});
const advancedOpen = ref(config.value.enrich.on);
</script>

<template>
  <ConfigPage :problems="own" testid="database-config">
    <ConfigStart
      v-if="props.config === undefined" title="Start here: connect a database" icon="database"
      body="Each database instance is one database. The chat finds its tables, answers questions about them, and keeps every query it writes as a fn to run again."
      :steps="['Name it, so people know what is in it.', 'Choose where it is: a new database is the easiest start.', 'Test the connection, choose what the chat may do and who may use it, then Save.']"
    />

    <ConfigSection title="What it is" about="A name people and the model read, so they know what is in it." icon="database" testid="database-name">
      <ConfigText :model-value="config.label" label="Name" help="Such as “Shop orders” or “Family lists”." placeholder="Shop orders" required :problem="at('label')" testid="database-label" @update:model-value="set({ label: $event })" />
    </ConfigSection>

    <ConfigSection title="Where it is" about="How fnloom reaches the database, from the machine this instance runs on." icon="server" testid="database-connection">
      <ConfigChoice v-model="kind" label="Kind" :options="KIND_OPTIONS" look="cards" testid="database-kind" />
      <ConfigText
        v-if="connection.kind === 'sqlite-new'" :model-value="connection.path" label="File name" help="Kept in this instance’s own data folder, which is backed up with it." placeholder="data.db" mono required
        :problem="at('connection.path')" testid="database-file" @update:model-value="patch({ path: $event })"
      />
      <ConfigText
        v-else-if="connection.kind === 'sqlite-file'" :model-value="connection.path" label="File" help="The SQLite file’s full path on the machine this instance runs on." placeholder="/home/ada/data/shop.db" mono required
        :problem="at('connection.path')" testid="database-path" @update:model-value="patch({ path: $event })"
      />
      <ConfigSecret
        v-else-if="postgres !== undefined" :model-value="postgres?.url ?? ''" label="Connection URL" help="It holds the password, so it is kept as a secret." placeholder="postgres://user:password@host:5432/database"
        required :problem="at('connection.url')" testid="database-url" @update:model-value="patch({ url: $event ?? '' })"
      />
      <template v-else-if="sqlServer !== undefined">
        <ConfigText :model-value="sqlServer.host" label="Host" help="The server’s name or address." placeholder="sql.example.com" mono required :problem="at('connection.host')" testid="database-host" @update:model-value="patch({ host: $event })" />
        <ConfigNumber :model-value="sqlServer.port" label="Port" help="Leave empty for SQL Server’s usual port." :fallback="1433" :min="1" :max="65535" :problem="at('connection.port')" testid="database-port" @update:model-value="patch({ port: $event })" />
        <ConfigText :model-value="sqlServer.database" label="Database" placeholder="shop" mono required :problem="at('connection.database')" testid="database-database" @update:model-value="patch({ database: $event })" />
        <ConfigText :model-value="sqlServer.user" label="User" help="The SQL Server sign-in it uses." mono required :problem="at('connection.user')" testid="database-user" @update:model-value="patch({ user: $event })" />
        <ConfigSecret :model-value="sqlServer.password" label="Password" required :problem="at('connection.password')" testid="database-password" @update:model-value="patch({ password: $event ?? '' })" />
        <ConfigToggle v-model="encrypt" label="Encrypt the connection" help="Leave on unless the server can’t take it." testid="database-encrypt" />
        <template v-if="encrypt">
          <ConfigToggle
            v-model="trust" label="Trust the server’s certificate as it is" testid="database-trust"
            help="Only for a server you reach on a network you trust: its certificate isn’t checked, so someone between could pose as it. On by itself for a server on this machine."
          />
          <ConfigText
            v-if="!trust" v-model="caFile" label="Certificate authority file" help="When the server’s certificate is signed by your own authority: its PEM file on the machine this instance runs on. Leave empty when the machine already trusts it."
            placeholder="/etc/ssl/certs/company-ca.pem" mono :problem="at('connection.caFile')" testid="database-ca-file"
          />
        </template>
      </template>
      <ConfigCheck :run="test" :disabled="waitFor !== ''" :wait-for="waitFor" about="Opens it read-only and counts its tables; reads no rows." testid="database-test" />
    </ConfigSection>

    <ConfigSection title="What the chat may do" about="Every change waits for the person to approve it, whatever you choose here." icon="shield" testid="database-may">
      <ConfigChoice v-model="data" label="Rows" :options="DATA_OPTIONS" look="cards" testid="database-data" />
      <ConfigChoice v-model="schema" label="Make and change tables" :options="SCHEMA_OPTIONS" look="cards" testid="database-schema" />
    </ConfigSection>

    <ConfigSection title="Who may use it" about="Who can ask about it, and run the queries saved for it." icon="users" testid="database-audience">
      <ConfigChoice v-model="visibility" label="Who" :options="AUDIENCE_OPTIONS" look="segmented" testid="database-visibility" />
      <ConfigPeople
        v-if="config.audience.visibility === 'shared'" v-model="people" label="People and groups" help="Search by name: everyone in a group chosen may use it too."
        :problem="at('audience.with')" testid="database-people"
      />
    </ConfigSection>

    <ConfigAdvanced v-model:open="advancedOpen" summary="Have a model describe each table better." testid="database-advanced">
      <ConfigToggle
        v-model="enrichOn" label="Better table descriptions" help="When a table’s columns change, a model reads a few of its rows and describes it: its choices, formats and what it is for. One model call per changed table."
        testid="database-enrich"
      />
      <ConfigText v-if="enrichOn" v-model="enrichModel" label="Model" help="Leave empty for the hub’s default model." placeholder="The hub’s default" mono testid="database-enrich-model" />
    </ConfigAdvanced>
  </ConfigPage>
</template>
