/**
 * The hub's own API groups (build 8, `core/api-index.ts`): its fns sorted into groups the way a system's are, so the
 * catalog writes `hub/api` and one `hub/api.<group>` per group and a small model walks the hub's API like any other.
 * The groups are given here, where the hub imports its contract, rather than on each fn: the names say the group.
 */
import { GENERAL_GROUP, type ApiGroupDecl, type FnDecl, type Manifest } from '@fnloom/core';

/** Each group, described once, with the hub fns in it. */
const GROUPS: ReadonlyArray<ApiGroupDecl & { readonly fns: readonly string[] }> = [
  { name: 'chat', title: 'Chat', description: 'Chat agents and subagents, sessions and their messages, searching and reading a compacted chat\'s earlier messages, listing the person\'s other chats and sending one a message, asking the person, and notifying them on their devices and in their Inbox.', fns: ['chat', 'chat_small', 'subagent', 'ask_user', 'sessions_list', 'session_messages', 'session_create', 'session_update', 'session_delete', 'chat_search', 'chat_read', 'chats_list', 'chat_send', 'chat_instances', 'notify_me'] },
  { name: 'catalog', title: 'Fns and types', description: 'Find, inspect, load, save and remove fns; read types, any list by query, the graph and item histories.', fns: ['fns_search', 'fns_examples', 'fns_get', 'fns_save', 'fns_remove', 'fns_allow_runs', 'fns_load', 'fns_drop', 'inspect', 'load', 'unload', 'types_get', 'query', 'graph', 'item_versions'] },
  { name: 'llm_fns', title: 'Llm fns', description: 'Make, check, save and remove llm fns: saved prompts with typed args and answers that call the fns they list.', fns: ['make_llm', 'llm_try', 'llm_save', 'llm_remove'] },
  { name: 'context', title: 'Context and memory', description: 'Find, read, load, drop and crawl context items, remember and forget, link context, see and switch what is injected into agents, review context (statuses, duplicates, contradictions, metadata), its groups, owners, proposals, history and sweeps, and plan: turn a request into a decision tree of questions, answer it and plan deeper, approve what its research staged, and the plan agent\'s own tools that stage cited context into a plan.', fns: ['ctx_search', 'ctx_load', 'ctx_drop', 'ctx_crawl', 'ctx_trace', 'ctx_get', 'remember', 'forget', 'memory_update', 'ctx_from_resource', 'ctx_link', 'ctx_unlink', 'ctx_injections_list', 'ctx_injection_set', 'ctx_review', 'ctx_status', 'ctx_merge', 'ctx_not_duplicate', 'ctx_reextract', 'ctx_new_status_get', 'ctx_new_status_set', 'ctx_edit', 'ctx_groups', 'ctx_group_add', 'ctx_group_update', 'ctx_group_remove', 'ctx_move', 'ctx_owner_set', 'ctx_history', 'ctx_revert', 'ctx_proposals', 'ctx_decide', 'ctx_sweep', 'ctx_export', 'ctx_import', 'ctx_plan', 'ctx_plan_get', 'ctx_answer', 'ctx_plan_expand', 'ctx_plan_approve', 'plan_read', 'plan_questions', 'plan_annotate', 'plan_stage', 'plan_unstage'] },
  { name: 'resources', title: 'Resources and files', description: 'Search, read, import, convert and send resources, and explore systems\' files.', fns: ['search_resources', 'resource_list', 'resource_read', 'resource_outline', 'resource_send', 'image_read', 'resource_convert', 'resource_import', 'resource_rename', 'resource_delete', 'explore_roots', 'explore_list', 'explore_read'] },
  { name: 'vault', title: 'Vault', description: 'Named values fns need (API keys, account ids, regions) that admins protect: list them with their placeholders, declare one, set a plain value or get a secret’s set form, clear, share, remove and read the audit.', fns: ['vault_list', 'vault_declare', 'vault_set', 'vault_clear', 'vault_share', 'vault_remove', 'vault_uses'] },
  { name: 'data', title: 'Data', description: 'Records of stored types: find, read, save, change and remove them, list the stored types, and read any fn\'s table with its visuals and row actions; query any data source in words (its types first).', fns: ['data_sets', 'records_find', 'record_get', 'records_table', 'record_versions', 'record_save', 'record_update', 'record_remove', 'read_table', 'visuals', 'row_actions', 'records_types', 'records_get_query', 'records_edit_query', 'records_run_query', 'records_drill_down', 'records_fns_available', 'records_fns_generate'] },
  { name: 'runs', title: 'Runs and spending', description: 'Follow, list and undo runs, read model calls, and how fns have been doing.', fns: ['run_status', 'run_wait', 'runs_list', 'run_get', 'run_tree', 'llm_call', 'model_calls', 'fns_metrics', 'run_background', 'turn_undo', 'system_calls'] },
  { name: 'systems', title: 'Systems', description: 'See, install, configure, switch and pair systems and their instances, move their own stores, and read about fnloom\'s own updates.', fns: ['update_status', 'update_notes', 'systems_list', 'system_get', 'system_fns', 'system_logs', 'configure_system', 'enable_system', 'switch_item', 'remove_system', 'install_system', 'start_system', 'stop_system', 'restart_system', 'upgrade_system', 'system_reimport', 'export_system_data', 'install_package', 'add_instance', 'remove_instance', 'instances_list', 'approve_pairing', 'create_pairing_token', 'pairings_list', 'auto_pairs_list', 'auto_pair_revoke', 'system_store', 'system_store_move', 'system_store_move_state', 'system_store_move_answer', 'system_store_backups', 'system_store_backup_delete'] },
  { name: 'models', title: 'Models', description: 'Model providers, which model does which job, and model limits.', fns: ['model_roles', 'model_limits', 'set_model_role', 'clear_model_role', 'set_model_limits', 'configure_provider', 'test_provider', 'set_model_category', 'providers_list', 'suggest_decision_get', 'suggest_decision_set', 'search_decision_get', 'search_decision_set'] },
  { name: 'people', title: 'Sign-in and sharing', description: 'Your settings, how you sign in, who sees what, and per-person connections.', fns: ['set_sign_in_limits', 'set_proxy_trust', 'actors_list', 'actor_settings_list', 'set_actor_setting', 'access_set', 'connection_update', 'connection_disconnect'] },
  { name: 'rules', title: 'Budgets and rules', description: 'Budgets, priorities and approval policies.', fns: ['set_budget', 'set_priority', 'set_policy', 'remove_rule', 'budgets_list', 'policies_list', 'priority_rules_list'] },
  { name: 'events', title: 'Events', description: 'The events the hub and its systems record as things happen: which you may listen to (by words or meaning, under a budget), one type in full with its sample and latest events, searching what happened, one event, waiting for the next one, and a test event (admins).', fns: ['events_catalog', 'event_type', 'events_search', 'event_get', 'event_wait', 'event_emit_test'] },
  { name: 'mcp', title: 'Hub MCPs', description: 'The MCP servers the hub offers other tools, and their tokens.', fns: ['create_mcp', 'update_mcp', 'rotate_mcp_secret', 'delete_mcp', 'preview_mcp', 'mcps_list', 'mcp_sessions_list', 'mint_mcp_token'] },
];

/** The hub's API groups' names, the general group's too: the groups a hub fn an extension adds may name (`FnDecl.group`). */
export const HUB_GROUP_NAMES: readonly string[] = [...GROUPS.map((group) => group.name), GENERAL_GROUP];

/** A hub fn's group: the one that lists it, else the general group. */
export function hubGroupOf(local: string): string {
  return GROUPS.find((group) => group.fns.includes(local))?.name ?? GENERAL_GROUP;
}

/** The hub's contract with its API groups: each fn in its group, each group described. */
export function withHubGroups(manifest: Manifest): Manifest {
  const fns: FnDecl[] = manifest.fns.map((fn) => ({ ...fn, group: fn.group ?? hubGroupOf(fn.name) }));
  const used = new Set(fns.map((fn) => fn.group));
  const groups = GROUPS.filter((group) => used.has(group.name)).map(({ name, title, description }): ApiGroupDecl => ({ name, title, description }));
  return { ...manifest, fns, groups: [...(manifest.groups ?? []), ...groups] };
}
