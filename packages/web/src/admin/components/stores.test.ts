/**
 * System stores in the admin pages: the placement step at install (each choice, an external database's fields, the
 * connection never shown back, the refusals) and the Storage panel in each state.
 */
import { StoreDecl, StoreView } from '@fnloom/core';
import { flushPromises, mount, RouterLinkStub } from '@vue/test-utils';
import { afterEach, describe, expect, it } from 'vitest';
import { pairing, storeMove, T0 } from '../test/fakes.ts';
import { emptyPlacement, migrationRows, placementInput, systemOfZip } from '../logic/stores.ts';
import InstallDialog from './InstallDialog.vue';
import PairingCard from './PairingCard.vue';
import RemoveDialog from './RemoveDialog.vue';
import StoreMoveDialog from './StoreMoveDialog.vue';
import StoragePanel from './StoragePanel.vue';
import StorePlacementStep from './StorePlacementStep.vue';

afterEach(() => { document.body.innerHTML = ''; });

const inBody = { attachTo: document.body, global: { stubs: { RouterLink: RouterLinkStub } } } as const;
const URL = 'postgres://notes:s3cret@db.local:5432/app';

function find(selector: string): HTMLElement {
  const el = document.body.querySelector<HTMLElement>(selector);
  if (el === null) { throw new Error(`no ${selector}`); }
  return el;
}
const all = (selector: string): HTMLElement[] => [...document.body.querySelectorAll<HTMLElement>(selector)];
const click = async (selector: string): Promise<void> => { find(selector).click(); await flushPromises(); };
async function type(el: HTMLElement, value: string): Promise<void> {
  if (el instanceof HTMLInputElement) { el.value = value; el.dispatchEvent(new Event('input', { bubbles: true })); }
  await flushPromises();
}
/** The input under a field's label. */
function field(label: string): HTMLInputElement {
  const id = all('label').find((l) => l.textContent.trim().startsWith(label))?.getAttribute('for');
  const el = id === null || id === undefined ? null : document.getElementById(id);
  if (!(el instanceof HTMLInputElement)) { throw new Error(`no field ${label}`); }
  return el;
}
/** Pick a placement (its radio). */
async function pick(placement: 'system' | 'hub' | 'external'): Promise<void> {
  const radio = find(`[data-testid=store-choice-${placement}] input`);
  if (radio instanceof HTMLInputElement) { radio.checked = true; radio.dispatchEvent(new Event('change', { bubbles: true })); }
  await flushPromises();
}

/** A dialog opened from closed, as its owner does. */
async function opened(props: Record<string, unknown> = {}) {
  const dialog = mount(InstallDialog, { ...inBody, props: { open: false, from: 'package', ...props } });
  await dialog.setProps({ open: true });
  await flushPromises();
  await type(field('Package'), '@acme/notes');
  await type(field('Version'), '1.0.0');
  return dialog;
}

const SOURCE = { package: '@acme/notes', version: '1.0.0' };

describe('the install placement step', () => {
  it('asks where the system keeps its data, with the system preselected and a line for each choice', async () => {
    const dialog = await opened();
    expect(find('[data-testid=store-placement] legend').textContent).toBe('Where should @acme/notes keep its data?');
    const radios = all('[data-testid=store-placement] input[type=radio]');
    expect(radios).toHaveLength(3);
    expect(radios.map((r) => r instanceof HTMLInputElement && r.checked)).toEqual([true, false, false]);
    const text = find('[data-testid=store-placement]').textContent;
    expect(text).toContain('With the system');
    expect(text).toContain('Default');
    expect(text).toContain('On the hub');
    expect(text).toContain('It stays if the system is removed or reinstalled');
    expect(text).toContain('External database');
    expect(all('[data-testid=store-external]')).toHaveLength(0);
    await click('[data-testid=install-submit]');
    expect(dialog.emitted('install')?.[0]).toEqual([SOURCE, true, { placement: 'system' }]);
    dialog.unmount();
  });

  it('leaves the step out, and gives no place, for a system the hub knows keeps no store', async () => {
    const dialog = await opened({ noStore: true });
    expect(all('[data-testid=store-placement]')).toHaveLength(0);
    await click('[data-testid=install-submit]');
    expect(dialog.emitted('install')?.[0]).toEqual([SOURCE, true, undefined]);
    dialog.unmount();
  });

  it('installs on the hub when picked', async () => {
    const dialog = await opened();
    await pick('hub');
    await click('[data-testid=install-submit]');
    expect(dialog.emitted('install')?.[0]).toEqual([SOURCE, true, { placement: 'hub' }]);
    dialog.unmount();
  });

  it('asks an external database for its engine, connection and schema, and checks them', async () => {
    const dialog = await opened();
    await pick('external');
    expect(find('[data-testid=store-external]').textContent).toContain('Postgres');
    await click('[data-testid=install-submit]');
    expect(dialog.emitted('install')).toBeUndefined();
    expect(field('Connection').getAttribute('aria-invalid')).toBe('true');
    expect(field('Schema').getAttribute('aria-invalid')).toBe('true');
    await type(field('Connection'), 'not a url');
    await type(field('Schema'), 'my-schema');
    await click('[data-testid=install-submit]');
    expect(dialog.emitted('install')).toBeUndefined();
    expect(document.body.textContent).toContain('Letters, digits and underscores');
    await type(field('Connection'), URL);
    await type(field('Schema'), 'notes');
    const engine = all('[data-testid=store-engine] [role=radio]').find((b) => b.textContent.includes('SQL Server'));
    engine?.click();
    await flushPromises();
    await click('[data-testid=install-submit]');
    expect(dialog.emitted('install')?.[0]).toEqual([SOURCE, true, { placement: 'external', engine: 'sqlserver', connection: URL, schema: 'notes' }]);
    dialog.unmount();
  });

  it('keeps the connection a password field, never shown back: not as text, and gone when the dialog opens again', async () => {
    const dialog = await opened();
    await pick('external');
    expect(field('Connection').type).toBe('password');
    // only the show/hide toggle every password field has (it shows what the person typed, never a saved value)
    expect(all('[data-testid=store-connection] button').map((b) => b.getAttribute('data-testid'))).toEqual(['reveal-password']);
    await type(field('Connection'), URL);
    expect(document.body.textContent).not.toContain('s3cret');
    await dialog.setProps({ open: false });
    await dialog.setProps({ open: true });
    await flushPromises();
    expect(all('[data-testid=store-external]')).toHaveLength(0);
    await pick('external');
    expect(field('Connection').value).toBe('');
    dialog.unmount();
  });

  it('says what an engine needs when the store keeps vectors, and refuses an engine the store does not accept', async () => {
    const decl = StoreDecl.parse({ description: 'Notes and their embeddings.', vectors: true, engines: ['sqlite', 'postgres'] });
    const dialog = await opened({ system: 'notes', store: decl });
    expect(find('[data-testid=store-placement] legend').textContent).toBe('Where should notes keep its data?');
    expect(find('[data-testid=store-placement]').textContent).toContain('Notes and their embeddings.');
    await pick('external');
    expect(find('[data-testid=store-vectors]').textContent).toContain('pgvector');
    const sqlServer = all('[data-testid=store-engine] [role=radio]').find((b) => b.textContent.includes('SQL Server'));
    sqlServer?.click();
    await flushPromises();
    expect(find('[data-testid=store-vectors]').textContent).toContain('SQL Server 2025');
    expect(find('[data-testid=store-refused]').textContent).toContain("can't be kept in an external sqlserver database");
    await type(field('Connection'), 'sqlserver://sa:pw@db:1433/app');
    await type(field('Schema'), 'notes');
    await click('[data-testid=install-submit]');
    expect(dialog.emitted('install')).toBeUndefined();
    dialog.unmount();
  });

  it('refuses the hub for a store that runs only on an external engine', () => {
    const decl = StoreDecl.parse({ description: 'x', engines: ['postgres'] });
    const checked = placementInput({ ...emptyPlacement(), placement: 'hub' }, decl);
    expect(checked.ok).toBe(false);
    expect(placementInput({ ...emptyPlacement(), placement: 'external', connection: URL, schema: 'notes' }, decl).ok).toBe(true);
  });

  it('names a zip\'s system in the question, and goes with an installed package zip', async () => {
    expect(systemOfZip('notes-1.2.0.zip')).toBe('notes');
    expect(systemOfZip('my-sys-0.10.3-beta.1.zip')).toBe('my-sys');
    expect(systemOfZip('notes.zip')).toBeUndefined();
    const dialog = mount(InstallDialog, { ...inBody, props: { open: false, from: 'zip' } });
    await dialog.setProps({ open: true });
    await flushPromises();
    expect(find('[data-testid=store-placement] legend').textContent).toBe('Where should this system keep its data?');
    dialog.unmount();
  });

  it('draws on its own, without a dialog, for the pairing page', async () => {
    const step = mount(StorePlacementStep, { ...inBody, props: { modelValue: emptyPlacement(), system: 'notes', decl: StoreDecl.parse({ description: 'Its notes.' }) } });
    expect(step.text()).toContain('Where should notes keep its data?');
    expect(step.text()).toContain('Its notes.');
    step.unmount();
  });
});

/** A store view, ready on the hub with two tables, three migrations and a snapshot. */
function storeView(overrides: Record<string, unknown> = {}): StoreView {
  return StoreView.parse({
    system: 'notes', instance: 'main', decl: { description: 'Notes, their tags and links.' }, placement: { placement: 'hub' }, holding: false,
    status: {
      state: 'ready', engine: 'sqlite', at: T0 - 60_000,
      migrations: { applied: [{ id: '001-notes', checksum: 'a', at: T0 - 86_400_000 }, { id: '002-tags', checksum: 'b', at: T0 - 3_600_000 }], pending: [] },
    },
    measure: { bytes: 2_097_152, tables: [{ name: 'notes', rows: 1204 }, { name: 'tags', rows: 1 }], at: T0 - 30_000 },
    file: { bytes: 2_097_152, snapshots: [{ name: '2026-11-27t10-00-00-000z-abc123.db', bytes: 1_048_576, at: T0 - 3_600_000 }] },
    ...overrides,
  });
}

function panel(view: StoreView) {
  return mount(StoragePanel, { ...inBody, props: { view, now: T0 } });
}

describe('the Storage panel', () => {
  it('shows a ready store on the hub: placement, engine, size, tables, migrations and snapshots', () => {
    const shown = panel(storeView());
    expect(shown.get('[data-testid=store-where]').text()).toBe('On the hub');
    expect(shown.get('[data-testid=store-engine-shown]').text()).toContain('SQLite');
    expect(shown.get('[data-testid=store-state]').text()).toBe('Ready');
    expect(shown.get('[data-testid=store-size]').text()).toBe('2.0 MB');
    expect(shown.get('[data-testid=store-tables]').text()).toContain('notes');
    expect(shown.get('[data-testid=store-tables]').text()).toContain('1,204 rows');
    expect(shown.get('[data-testid=store-tables]').text()).toContain('1 row');
    const migrations = shown.findAll('[data-testid=store-migrations] li');
    expect(migrations.map((m) => m.attributes('data-status'))).toEqual(['applied', 'applied']);
    expect(migrations[1]?.text()).toContain('1h ago');
    // an older date reads as the date alone
    expect(migrations[0]?.text()).not.toContain(' ago');
    expect(shown.get('[data-testid=store-snapshots]').text()).toContain('1.0 MB');
    expect(shown.find('[data-testid=store-holding]').exists()).toBe(false);
    expect(shown.find('[data-testid=store-error]').exists()).toBe(false);
    shown.unmount();
  });

  it('says calls are being held while it prepares, migrates or moves, with pending migrations', () => {
    for (const state of ['preparing', 'migrating', 'moving'] as const) {
      const shown = panel(storeView({
        holding: true,
        status: { state, engine: 'sqlite', at: T0, migrations: { applied: [{ id: '001-notes', checksum: 'a', at: T0 - 1_000 }], pending: ['002-tags'] } },
      }));
      expect(shown.attributes('data-state')).toBe(state);
      expect(shown.get('[data-testid=store-holding]').text()).toContain('Calls are being held');
      expect(shown.get('[data-testid=store-state]').text()).toBe(state === 'preparing' ? 'Preparing' : state === 'migrating' ? 'Migrating' : 'Moving');
      expect(shown.findAll('[data-testid=store-migrations] li').map((m) => m.attributes('data-status'))).toEqual(['applied', 'pending']);
      shown.unmount();
    }
  });

  it('shows a failed store with its error, on the migration that failed', () => {
    const error = 'near "TABEL": syntax error';
    const view = storeView({
      holding: true,
      status: { state: 'failed', engine: 'sqlite', at: T0, error, migrations: { applied: [{ id: '001-notes', checksum: 'a', at: T0 - 1_000 }], pending: ['002-tags', '003-links'] } },
    });
    const shown = panel(view);
    expect(shown.get('[data-testid=store-state]').text()).toBe('Failed');
    expect(shown.get('[data-testid=store-error]').text()).toContain(error);
    expect(shown.findAll('[data-testid=store-migrations] li').map((m) => m.attributes('data-status'))).toEqual(['applied', 'failed', 'pending']);
    expect(shown.get('[data-testid=migration-error]').text()).toBe(error);
    expect(migrationRows(view).map((m) => m.status)).toEqual(['applied', 'failed', 'pending']);
    shown.unmount();
  });

  it('shows a store not opened yet, and one with the system counted by the system', () => {
    const fresh = panel(storeView({ placement: { placement: 'system' }, status: undefined, measure: undefined, file: undefined, holding: false }));
    expect(fresh.get('[data-testid=store-where]').text()).toBe('With the system');
    expect(fresh.get('[data-testid=store-state]').text()).toBe('Not opened yet');
    expect(fresh.get('[data-testid=store-size]').text()).toBe('Not measured yet');
    expect(fresh.get('[data-testid=store-no-tables]').text()).toBe('Not counted yet.');
    fresh.unmount();
    const counted = panel(storeView({ placement: { placement: 'system' }, file: undefined, measure: { bytes: 4096, tables: [], at: T0 } }));
    expect(counted.get('[data-testid=store-size]').text()).toBe('4.0 KB');
    expect(counted.get('[data-testid=store-no-tables]').text()).toBe('No tables yet.');
    counted.unmount();
  });

  it('shows an external store by engine and schema, never its connection', () => {
    const view = storeView({
      placement: { placement: 'external', engine: 'postgres', schema: 'notes', connection: URL }, file: undefined,
      measure: { tables: [{ name: 'notes', rows: 3 }], at: T0 },
    });
    expect(JSON.stringify(view)).not.toContain('s3cret');
    const shown = panel(view);
    expect(shown.get('[data-testid=store-where]').text()).toBe('External database');
    expect(shown.get('[data-testid=store-engine-shown]').text()).toBe('Postgres, schema notes');
    expect(shown.get('[data-testid=store-size]').text()).toBe('Not measured for an external database');
    expect(shown.text()).not.toContain('s3cret');
    shown.unmount();
  });

  it('offers Move for a ready store, not while it moves or isn\'t ready, and says no backups when it has none', async () => {
    const shown = panel(storeView());
    expect(shown.get('[data-testid=store-move]').attributes('disabled')).toBeUndefined();
    await shown.get('[data-testid=store-move]').trigger('click');
    expect(shown.emitted('move')).toHaveLength(1);
    expect(shown.get('[data-testid=store-backups]').text()).toContain('No backups.');
    shown.unmount();
    const moving = panel(storeView({ move: storeMove() }));
    expect(moving.get('[data-testid=store-move]').attributes('disabled')).toBeDefined();
    expect(moving.get('[data-testid=store-moving]').text()).toContain('With the system → On the hub');
    moving.unmount();
    const failed = panel(storeView({ move: storeMove({ phase: 'failed', error: 'no route to db', endedAt: T0 }) }));
    expect(failed.get('[data-testid=store-move-failed]').text()).toContain('no route to db');
    expect(failed.get('[data-testid=store-move-failed]').text()).toContain('stayed where it was');
    failed.unmount();
  });

  it('lists backups with where, size, when and why, marks an orphaned one, and deletes after asking', async () => {
    const backups = [
      { id: 'a1.db', system: 'notes', instance: 'main', where: { placement: 'hub' }, bytes: 2_097_152, at: T0 - 3_600_000, reason: 'move' },
      { id: 'old-pg', system: 'notes', instance: 'archive', where: { placement: 'external', engine: 'postgres', schema: 'notes_old' }, at: T0 - 86_400_000 * 9, reason: 'removed', orphaned: true },
    ];
    const shown = panel(storeView({ backups }));
    const rows = shown.findAll('[data-testid=store-backup-list] li');
    expect(rows[0]?.text()).toContain('On the hub');
    expect(rows[0]?.text()).toContain('Left by a move');
    expect(rows[0]?.text()).toContain('2.0 MB');
    expect(rows[0]?.text()).toContain('1h ago');
    expect(rows[0]?.find('[data-testid=backup-orphaned]').exists()).toBe(false);
    expect(rows[1]?.text()).toContain('External database · Postgres, schema notes_old');
    expect(rows[1]?.text()).toContain('Kept when it was removed');
    expect(rows[1]?.find('[data-testid=backup-orphaned]').exists()).toBe(true);
    await rows[1]?.get('[data-testid=backup-delete]').trigger('click');
    await flushPromises();
    expect(document.body.textContent).toContain('its tables stay in their schema'.replace('its', 'Its'));
    await click('[data-testid=confirm]');
    expect(shown.emitted('deleteBackup')?.[0]).toEqual(['old-pg']);
    await shown.setProps({ deletedNote: 'Its tables are still in the schema notes_old.' });
    expect(shown.get('[data-testid=backup-note]').text()).toContain('notes_old');
    shown.unmount();
  });
});

function moveDialog(view: StoreView, props: Record<string, unknown> = {}) {
  return mount(StoreMoveDialog, { ...inBody, props: { open: false, view, ...props } });
}

describe('the move dialog', () => {
  it('picks anywhere but where the store is, and starts the move', async () => {
    const dialog = moveDialog(storeView());
    await dialog.setProps({ open: true });
    await flushPromises();
    expect(find('[data-testid=store-placement] legend').textContent).toBe('Move it to…');
    expect(all('[data-testid=store-choice-hub]')).toHaveLength(0);
    expect(all('[data-testid=store-choice-system] input').map((r) => r instanceof HTMLInputElement && r.checked)).toEqual([true]);
    await click('[data-testid=move-start]');
    expect(dialog.emitted('move')?.[0]).toEqual([{ placement: 'system' }]);
    dialog.unmount();
  });

  it('shows the copy as it goes: phase, step, tables, rows and bytes', async () => {
    const move = storeMove({ progress: { step: 'transferring', tables: { done: 2, total: 5 }, table: 'notes', rows: 21_550, bytes: { done: 3_145_728, total: 6_291_456 } } });
    const dialog = moveDialog(storeView({ move, holding: true }));
    await dialog.setProps({ open: true });
    await flushPromises();
    expect(find('[data-testid=move-progress]').dataset['phase']).toBe('copying');
    expect(find('[data-testid=move-phase]').textContent).toBe('Copying');
    const facts = find('[data-testid=move-facts]').textContent;
    expect(facts).toContain('Sending the copy across');
    expect(facts).toContain('2 of 5');
    expect(facts).toContain('notes');
    expect(facts).toContain('21,550');
    expect(facts).toContain('3.0 MB of 6.0 MB');
    expect(find('[role=progressbar]').getAttribute('aria-valuenow')).toBe('50');
    expect(find('[data-testid=move-close]').textContent).toContain('it keeps going');
    dialog.unmount();
  });

  it('asks about the runs still going: cancel them or keep waiting', async () => {
    const dialog = moveDialog(storeView({ move: storeMove({ phase: 'waiting', running: ['run_1', 'run_2'], asking: T0 - 1_000, progress: { tables: { done: 0, total: 0 }, rows: 0, bytes: { done: 0, total: 0 } } }) }));
    await dialog.setProps({ open: true });
    await flushPromises();
    expect(find('[data-testid=move-ask]').textContent).toContain('2 runs are still going.');
    await click('[data-testid=move-cancel-runs]');
    await click('[data-testid=move-keep-waiting]');
    expect(dialog.emitted('answer')).toEqual([['cancel'], ['wait']]);
    dialog.unmount();
  });

  it('says why a move failed, and that the old placement is still live', async () => {
    const view = storeView();
    const dialog = moveDialog(view);
    await dialog.setProps({ open: true });
    await flushPromises();
    await click('[data-testid=move-start]');
    await dialog.setProps({ view: { ...view, move: storeMove({ move: 'move_0000000002', from: { placement: 'hub' }, to: { placement: 'system' }, phase: 'failed', error: 'the copy came out short', endedAt: T0 }) } });
    const failed = find('[data-testid=move-error]').textContent;
    expect(failed).toContain('the copy came out short');
    expect(failed).toContain('still live in its old place (On the hub)');
    expect(find('[data-testid=move-close]').textContent).toBe('Close');
    dialog.unmount();
  });
});

describe('removing a system that keeps a store', () => {
  it('asks whether to keep its data, with keep preselected', async () => {
    const dialog = mount(RemoveDialog, { ...inBody, props: { open: false, title: 'Remove notes?', body: 'Its fns stop.', keepsStore: true } });
    await dialog.setProps({ open: true });
    await flushPromises();
    expect(all('[data-testid=remove-store] input').map((r) => r instanceof HTMLInputElement && r.checked)).toEqual([true, false]);
    await click('[data-testid=confirm]');
    const radio = find('[data-testid=remove-delete] input');
    if (radio instanceof HTMLInputElement) { radio.checked = true; radio.dispatchEvent(new Event('change', { bubbles: true })); }
    await flushPromises();
    await click('[data-testid=confirm]');
    expect(dialog.emitted('confirm')).toEqual([[true], [false]]);
    dialog.unmount();
    const plain = mount(RemoveDialog, { ...inBody, props: { open: false, title: 'Remove fs?', body: 'Its fns stop.' } });
    await plain.setProps({ open: true });
    await flushPromises();
    expect(all('[data-testid=remove-store]')).toHaveLength(0);
    await click('[data-testid=confirm]');
    expect(plain.emitted('confirm')).toEqual([[undefined]]);
    plain.unmount();
  });
});

describe('the pairing card and the fleet add dialog', () => {
  it('asks a pairing that keeps a store where it lives, and approves with it', async () => {
    const request = pairing({ store: { description: 'Its events.', vectors: false, engines: ['sqlite', 'postgres', 'sqlserver'] } });
    const card = mount(PairingCard, { ...inBody, props: { pairing: request, now: T0 } });
    expect(card.text()).toContain(`Where should ${request.name} keep its data?`);
    await pick('hub');
    await card.get('[data-testid=pairing-approve]').trigger('click');
    expect(card.emitted('approve')?.[0]).toEqual([undefined, { placement: 'hub' }]);
    card.unmount();
    const plain = mount(PairingCard, { ...inBody, props: { pairing: pairing(), now: T0 } });
    expect(plain.find('[data-testid=store-placement]').exists()).toBe(false);
    await plain.get('[data-testid=pairing-approve]').trigger('click');
    expect(plain.emitted('approve')?.[0]).toEqual([undefined, undefined]);
    plain.unmount();
  });

  it('asks to read it again', async () => {
    const shown = panel(storeView());
    await shown.get('[data-testid=store-refresh]').trigger('click');
    expect(shown.emitted('refresh')).toHaveLength(1);
    shown.unmount();
  });
});
