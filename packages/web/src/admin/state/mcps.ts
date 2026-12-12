/**
 * Hub MCPs: the list (with sessions open now and calls today), the ready-made ones systems offer, and making one (from
 * a ready-made one in one click, under a free route), and one MCP's page: its settings, its
 * rules as a draft with the live preview of what they expose (asked again as the draft changes, only the latest
 * answer counting), saving, enabling, rotating its secret, deleting it, its open sessions, and trying it from the
 * browser with its secret. A secret is shown once, when it is made or rotated: the store keeps it in memory only
 * until the page closes. Session secrets (one extra secret per remote session) are listed, made (the new one kept,
 * with its label, until the page closes) and revoked.
 */
import {
  HUB_MCP_PRESETS, type ActorId, type HubMcpId, type HubMcpInput, type HubMcpView, type McpRules, type McpScopePreview, type McpSecretId, type McpSessionSecretView, type McpSessionView,
} from '@fnloom/core';
import { computed, ref, shallowRef } from 'vue';
import { Loaded, Task, type Outcome } from '../../state/loaded.ts';
import type { AdminApi } from '../api.ts';
import { presetInput, presetsOf, type McpPresetView } from '../logic/mcps.ts';
import type { McpProbe, ProbeResult } from '../probe.ts';

type McpsApi = Pick<AdminApi, 'mcps' | 'createMcp' | 'contributions'>;
type McpApi = Pick<AdminApi, 'mcp' | 'updateMcp' | 'rotateMcpSecret' | 'deleteMcp' | 'previewMcp' | 'mcpSessions' | 'mcpSecrets' | 'createMcpSecret' | 'revokeMcpSecret'>;

/** The MCPs list. */
export class McpsStore {
  readonly #api: McpsApi;
  readonly list = new Loaded<readonly HubMcpView[]>();
  readonly create = new Task();
  /** The ready-made MCPs systems offer (`hub/mcp-presets`). */
  readonly presets = new Loaded<readonly McpPresetView[]>();
  /** The ready-made MCP being made now (`system/name`), '' when none. */
  readonly making = ref('');
  /** Why making one from a ready-made MCP failed, '' when it didn't. */
  readonly presetProblem = ref('');

  constructor(api: McpsApi) {
    this.#api = api;
  }

  async load(quiet = false): Promise<void> {
    await this.list.load(() => this.#api.mcps.call({}), "Couldn't load the MCPs.", quiet);
  }

  /** Make an MCP; answers it with its secret (the only time the secret is shown). */
  async make(input: HubMcpInput): Promise<Outcome<{ mcp: HubMcpView; secret: string }>> {
    const result = await this.create.run(() => this.#api.createMcp.call(input), "Couldn't make that MCP.");
    if (result.ok) { this.list.set([...(this.list.value.value ?? []), result.value.mcp]); }
    return result;
  }

  /** The ready-made MCPs the connected systems offer. */
  async loadPresets(quiet = false): Promise<void> {
    await this.presets.load(async () => presetsOf(await this.#api.contributions.call({ registry: HUB_MCP_PRESETS })), "Couldn't load the ready-made MCPs.", quiet);
  }

  /** Make an MCP from a ready-made one, run as `user`, under its route or the first free one after it (`tasks-2`). */
  async makeFrom(preset: McpPresetView, user: ActorId): Promise<Outcome<{ mcp: HubMcpView; secret: string }>> {
    this.making.value = `${preset.system}/${preset.name}`;
    this.presetProblem.value = '';
    try {
      const result = await this.make(presetInput(preset.mcp, user, (this.list.value.value ?? []).map((mcp) => mcp.slug)));
      if (!result.ok) { this.presetProblem.value = result.problem; }
      return result;
    } finally {
      this.making.value = '';
    }
  }
}

/** One MCP's page. */
export class McpStore {
  readonly #api: McpApi;
  readonly #probe: McpProbe;
  readonly id = ref<HubMcpId | undefined>(undefined);
  readonly view = new Loaded<HubMcpView>();
  readonly sessions = new Loaded<readonly McpSessionView[]>();
  /** The rules being edited (the saved ones until changed). */
  readonly draft = shallowRef<McpRules | undefined>(undefined);
  readonly preview = new Loaded<McpScopePreview>();
  readonly save = new Task();
  readonly rotate = new Task();
  readonly remove = new Task();
  /** The secret made or rotated on this page, until it closes. */
  readonly secret = ref('');
  /** The MCP's session secrets (no secret in them). */
  readonly sessionSecrets = new Loaded<readonly McpSessionSecretView[]>();
  readonly issue = new Task();
  readonly revoke = new Task();
  /** The session secret made on this page, with its label, until it closes (shown once). */
  readonly issued = shallowRef<{ readonly label: string; readonly secret: string } | undefined>(undefined);
  readonly tried = new Loaded<ProbeResult>();
  /** Whether the draft differs from the saved rules. */
  readonly changed = computed(() => this.draft.value !== undefined && JSON.stringify(this.draft.value) !== JSON.stringify(this.view.value.value?.rules));

  constructor(api: McpApi, probe: McpProbe) {
    this.#api = api;
    this.#probe = probe;
  }

  /** Show an MCP (and, when it was just made, the secret it came with). */
  async open(id: HubMcpId, secret = ''): Promise<void> {
    if (this.id.value !== id) { this.close(); }
    this.id.value = id;
    if (secret !== '') { this.secret.value = secret; }
    await this.view.load(() => this.#api.mcp.call({ mcp: id }), "Couldn't load this MCP.", this.view.value.value?.id === id);
    const view = this.view.value.value;
    if (view !== undefined && this.draft.value === undefined) { this.edit(view.rules); }
  }

  close(): void {
    this.id.value = undefined;
    this.view.reset();
    this.sessions.reset();
    this.preview.reset();
    this.tried.reset();
    this.draft.value = undefined;
    this.secret.value = '';
    this.sessionSecrets.reset();
    this.issued.value = undefined;
  }

  /** Change the draft rules and ask what they would expose. */
  edit(rules: McpRules): void {
    this.draft.value = rules;
    void this.preview.load(() => this.#api.previewMcp.call({ rules }), "Couldn't preview these rules.", this.preview.value.value !== undefined);
  }

  /** Put the draft back to the saved rules. */
  revert(): void {
    const view = this.view.value.value;
    if (view !== undefined) { this.edit(view.rules); }
  }

  /** Save a change to the MCP (the draft rules unless the change names its own). */
  async update(change: Partial<HubMcpInput> = {}): Promise<Outcome<HubMcpView>> {
    const id = this.id.value;
    if (id === undefined) { return { ok: false, problem: 'No MCP is open.' }; }
    const rules = change.rules ?? this.draft.value;
    const result = await this.save.run(() => this.#api.updateMcp.call({ mcp: id, ...change, ...(rules === undefined ? {} : { rules }) }), "Couldn't save the MCP.");
    if (result.ok) {
      this.view.set(result.value);
      this.draft.value = result.value.rules;
    }
    return result;
  }

  /** A new secret; every open session ends. Kept to show once. */
  async rotateSecret(): Promise<Outcome<{ secret: string }>> {
    const id = this.id.value;
    if (id === undefined) { return { ok: false, problem: 'No MCP is open.' }; }
    const result = await this.rotate.run(() => this.#api.rotateMcpSecret.call({ mcp: id }), "Couldn't rotate the secret.");
    if (result.ok) {
      this.secret.value = result.value.secret;
      this.sessions.set([]);
    }
    return result;
  }

  async delete(): Promise<boolean> {
    const id = this.id.value;
    if (id === undefined) { return false; }
    const result = await this.remove.run(() => this.#api.deleteMcp.call({ mcp: id }), "Couldn't delete the MCP.");
    return result.ok && result.value.ok;
  }

  async loadSessions(quiet = false): Promise<void> {
    const id = this.id.value;
    if (id === undefined) { return; }
    await this.sessions.load(() => this.#api.mcpSessions.call({ mcp: id }), "Couldn't load this MCP's sessions.", quiet);
  }

  async loadSecrets(quiet = false): Promise<void> {
    const id = this.id.value;
    if (id === undefined) { return; }
    await this.sessionSecrets.load(() => this.#api.mcpSecrets.call({ mcp: id }), "Couldn't load this MCP's session secrets.", quiet);
  }

  /** A new secret for one remote session, with its label; kept to show once. */
  async issueSecret(label: string): Promise<Outcome<{ item: McpSessionSecretView; secret: string }>> {
    const id = this.id.value;
    if (id === undefined) { return { ok: false, problem: 'No MCP is open.' }; }
    const result = await this.issue.run(() => this.#api.createMcpSecret.call({ mcp: id, label }), "Couldn't make that secret.");
    if (result.ok) {
      this.issued.value = { label: result.value.item.label, secret: result.value.secret };
      this.sessionSecrets.set([result.value.item, ...(this.sessionSecrets.value.value ?? [])]);
    }
    return result;
  }

  /** Revoke a session secret: that session is cut off; the rest go on. */
  async revokeSecret(secret: McpSecretId): Promise<Outcome<{ ok: boolean }>> {
    const id = this.id.value;
    if (id === undefined) { return { ok: false, problem: 'No MCP is open.' }; }
    const result = await this.revoke.run(() => this.#api.revokeMcpSecret.call({ mcp: id, secret }), "Couldn't revoke that secret.");
    if (result.ok) { this.sessionSecrets.set((this.sessionSecrets.value.value ?? []).filter((item) => item.id !== secret)); }
    return result;
  }

  /** Try the MCP as a client would, with `secret` (the one shown on this page when blank). */
  async tryIt(secret: string): Promise<void> {
    const view = this.view.value.value;
    const key = secret.trim() === '' ? this.secret.value : secret.trim();
    if (view === undefined || key === '') { return; }
    await this.tried.load(() => this.#probe.tools(view.url, key), "Couldn't reach the MCP with that secret.");
  }
}
