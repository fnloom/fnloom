/**
 * The sign-in fields of a remote service (`RemoteAuthFields`) and the name/value rows they draw headers with
 * (`PairRowsEditor`), with the app's stand-ins: picking a way and whose credentials, typing a shared token, header rows
 * added, typed and removed, kept header values replaced, OAuth scopes and client, and what is asked when the secret is
 * typed elsewhere; and the fake page host itself (`fakeHost`): its query, links and moves, and what it said.
 */
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { QualifiedName, RunId, SessionId } from '@fnloom/core';
import { afterEach, describe, expect, it } from 'vitest';
import { defineComponent, h, ref, type FunctionalComponent } from 'vue';
import type { PathProblems } from './problems.ts';
import PairRowsEditor from './PairRowsEditor.vue';
import RemoteAuthFields from './RemoteAuthFields.vue';
import type { AuthDraft, PairRow, RemoteAuthKind } from './remote-config.ts';
import { fakeHost, fakeHub } from './testing.ts';

afterEach(() => { document.body.innerHTML = ''; });

const BLANK: AuthDraft = { kind: 'none', per: 'shared', token: '', headers: [], scopes: [], clientId: '', clientSecret: '', kept: [] };

/** A ChipInput stand-in that adds what `read` makes of each typed text, so a test can type scopes. */
const typedChips: { texts: string[] } = { texts: [] };
const ChipInput: FunctionalComponent<{ modelValue: readonly string[]; read: (text: string) => string | undefined }, { 'update:modelValue': [value: string[]] }> = (props, { emit }) =>
  h('button', {
    type: 'button', 'data-part': 'ChipInput', 'data-value': JSON.stringify(props.modelValue),
    onClick: () => { emit('update:modelValue', [...props.modelValue, ...typedChips.texts.flatMap((text) => { const read = props.read(text); return read === undefined ? [] : [read]; })]); },
  });
ChipInput.props = ['modelValue', 'read'];

function made() {
  const host = fakeHost({ hub: fakeHub({}).hub, system: 'api', page: 'config' });
  Object.assign(host.parts.components, { ChipInput });
  return host;
}

/** RemoteAuthFields under a parent that keeps its model, as a config page does. */
function mountAuth(start: AuthDraft, props: { problems?: PathProblems; kinds?: readonly RemoteAuthKind[]; secrets?: boolean } = {}): { wrapper: VueWrapper; auth: { value: AuthDraft } } {
  const auth = ref<AuthDraft>(start);
  const Parent = defineComponent({ setup: () => () => h(RemoteAuthFields, { ...props, modelValue: auth.value, 'onUpdate:modelValue': (next: AuthDraft) => { auth.value = next; } }) });
  const wrapper = mount(Parent, { global: { provide: made().provide } });
  return { wrapper, auth };
}

const input = (wrapper: VueWrapper, label: string) => wrapper.find(`[data-part="Input"][label="${label}"] input`);

describe('RemoteAuthFields', () => {
  it('offers the ways it is given, and picks a way and whose credentials', async () => {
    const { wrapper, auth } = mountAuth(BLANK, { kinds: ['none', 'bearer'] });
    expect(wrapper.findAll('[data-testid="auth-kind"] [data-pick]').map((b) => b.text())).toEqual(['none', 'bearer']);
    expect(wrapper.find('[data-testid="auth-per"]').exists()).toBe(false);
    await wrapper.find('[data-testid="auth-kind"] [data-pick="bearer"]').trigger('click');
    expect(auth.value.kind).toBe('bearer');
    expect(wrapper.text()).toContain('One set for everyone, typed here and kept sealed.');
    await wrapper.find('[data-testid="auth-per"] [data-pick="person"]').trigger('click');
    expect(auth.value.per).toBe('person');
    expect(wrapper.text()).toContain('Each person types their own on the connections page.');
    // a person's own token is typed on the connections page, not here
    expect(wrapper.find('[data-testid="auth-token"]').exists()).toBe(false);
  });

  it('types a shared token, and says when one is kept', async () => {
    const { wrapper, auth } = mountAuth({ ...BLANK, kind: 'bearer', kept: ['token'] }, { problems: { 'auth.token': 'Too short.', auth: 'Check the sign-in.' } });
    const token = wrapper.find('[data-testid="auth-token"]');
    expect(token.attributes('placeholder')).toBe('Kept; type a new one to replace it');
    expect(token.attributes('error')).toBe('Too short.');
    expect(wrapper.find('[role="alert"]').text()).toBe('Check the sign-in.');
    await token.find('input').setValue('s3cret');
    expect(auth.value.token).toBe('s3cret');
  });

  it('adds, types and removes header rows', async () => {
    const { wrapper, auth } = mountAuth({ ...BLANK, kind: 'headers' });
    expect(wrapper.text()).toContain('Sealed by the hub once saved.');
    await wrapper.find('[data-testid="auth-headers"] [data-part="Button"]').trigger('click');
    expect(auth.value.headers).toEqual([{ name: '', value: '' }]);
    await input(wrapper, 'Headers: name 1').setValue('X-Api-Key');
    await input(wrapper, 'Headers: value 1').setValue('abc');
    expect(auth.value.headers).toEqual([{ name: 'X-Api-Key', value: 'abc' }]);
    expect(wrapper.find('[data-part="IconButton"]').attributes('label')).toBe('Remove X-Api-Key');
    await wrapper.find('[data-part="IconButton"]').trigger('click');
    expect(auth.value.headers).toEqual([]);
  });

  it('keeps header values sealed until Replace clears them for typing', async () => {
    const { wrapper, auth } = mountAuth({ ...BLANK, kind: 'headers', headers: [{ name: 'X-Api-Key', value: 'old' }], kept: ['values', 'token'] });
    expect(wrapper.find('[data-testid="pairs-kept"]').text()).toContain('The values are kept sealed for X-Api-Key.');
    await wrapper.find('[data-testid="pairs-kept"] [data-part="Button"]').trigger('click');
    expect(auth.value.kept).toEqual(['token']);
    expect(auth.value.headers).toEqual([{ name: 'X-Api-Key', value: '' }]);
    expect(wrapper.find('[data-testid="pairs-kept"]').exists()).toBe(false);
  });

  it('asks only for header names when each person or an admin elsewhere types the values', async () => {
    const person = mountAuth({ ...BLANK, kind: 'headers', per: 'person', headers: [{ name: 'X-Key', value: '' }] });
    expect(person.wrapper.text()).toContain('Each person types these values when they connect.');
    expect(input(person.wrapper, 'Headers: value 1').exists()).toBe(false);
    const record = mountAuth({ ...BLANK, kind: 'headers', headers: [{ name: 'X-Key', value: '' }] }, { secrets: false });
    expect(record.wrapper.text()).toContain('An admin types these values once, on the sign-ins page.');
    expect(record.wrapper.text()).toContain('an admin types it once on the sign-ins page');
  });

  it('takes OAuth scopes and a client, the secret only with an id', async () => {
    const { wrapper, auth } = mountAuth({ ...BLANK, kind: 'oauth', kept: ['clientSecret'] }, { problems: { 'auth.clientId': 'Bad id.' } });
    expect(wrapper.text()).toContain('An admin signs in once on the connections page');
    expect(wrapper.find('[data-part="Input"][label="Client secret"]').attributes('disabled')).toBeDefined();
    expect(wrapper.find('[data-part="Input"][label="Client secret"]').attributes('placeholder')).toBe('Kept; type to replace');
    typedChips.texts = ['  read ', '   '];
    await wrapper.find('[data-part="ChipInput"]').trigger('click');
    expect(auth.value.scopes).toEqual(['read']);
    await input(wrapper, 'Client ID').setValue('client-1');
    await input(wrapper, 'Client secret').setValue('shh');
    expect(auth.value).toMatchObject({ clientId: 'client-1', clientSecret: 'shh' });
    expect(wrapper.find('[data-part="Input"][label="Client ID"]').attributes('error')).toBe('Bad id.');
  });
});

describe('PairRowsEditor on its own', () => {
  it('draws secret values as passwords, and its hint or error', async () => {
    const rows = ref<readonly PairRow[]>([{ name: 'A', value: '1' }, { name: '', value: '2' }]);
    const wrapper = mount(PairRowsEditor, {
      props: { label: 'Env', rows: rows.value, secret: true, hint: 'Values are sealed.', 'onUpdate:rows': (next: readonly PairRow[]) => { rows.value = next; void wrapper.setProps({ rows: next }); } },
      global: { provide: made().provide },
    });
    expect(wrapper.find('[data-part="Input"][label="Env: value 1"]').attributes('type')).toBe('password');
    expect(wrapper.findAll('[data-part="IconButton"]').map((b) => b.attributes('label'))).toEqual(['Remove A', 'Remove this row']);
    expect(wrapper.find('.hint').text()).toBe('Values are sealed.');
    await wrapper.findAll('[data-part="IconButton"]')[0]?.trigger('click');
    expect(rows.value).toEqual([{ name: '', value: '2' }]);
    await wrapper.setProps({ error: 'Name every row.' });
    expect(wrapper.find('[role="alert"]').text()).toBe('Name every row.');
    expect(wrapper.find('.hint').exists()).toBe(false);
    await wrapper.setProps({ kept: true, rows: [] });
    expect(wrapper.find('[data-testid="pairs-kept"]').text()).toBe('The values are kept sealed.Replace');
    await wrapper.find('[data-testid="pairs-kept"] [data-part="Button"]').trigger('click');
    // the stand-in button hands its click on as well as emitting it, so Replace may be heard twice
    expect(wrapper.emitted('replace')?.length).toBeGreaterThan(0);
  });
});

describe('fakeHost', () => {
  it('keeps the query, links to places, and records moves and notes', async () => {
    const made = fakeHost({ hub: fakeHub({}).hub, system: 'fs', page: 'files', path: ['a'], query: { q: 'x' } });
    const { host, parts } = made;
    expect(host.query.values).toEqual({ q: 'x' });
    expect(host.query.get('q')).toBe('x');
    host.query.set({ q: undefined, tab: 'b' });
    expect(made.here.query).toEqual({ tab: 'b' });
    const bound = host.query.bind('sort', 'name');
    expect(bound.value).toBe('name');
    bound.value = 'size';
    expect(host.query.get('sort')).toBe('size');
    bound.value = 'name';
    expect(host.query.get('sort')).toBeUndefined();

    expect(host.href({ page: 'files', path: ['x', 'y'] })).toBe('/s/fs/files/x/y');
    expect(host.href({})).toBe('/s/fs/files/');
    expect(host.chatHref(SessionId.parse('ses_1'))).toBe('/chat/ses_1');
    expect(host.runHref(RunId.parse('run_1'))).toBe('/run/run_1');
    host.goChat(SessionId.parse('ses_1'));
    host.goRun(RunId.parse('run_1'));
    host.go({ page: 'other', query: { z: '1' } });
    expect(made.here).toMatchObject({ path: [], query: { z: '1' } });
    host.go({ path: ['p'] });
    expect(made.here.path).toEqual(['p']);
    parts.go({ fn: QualifiedName.parse('fs/read') });
    expect(made.moves).toEqual([{ chat: 'ses_1' }, { run: 'run_1' }, { page: 'other', query: { z: '1' } }, { path: ['p'] }, { fn: 'fs/read' }]);
    expect(parts.href({ connect: 'linear' })).toBe('/app/{"connect":"linear"}');
    expect(parts.bytes(12)).toBe('12 B');

    host.notify.ok('Saved', 'All good.');
    host.notify.error('Failed');
    expect(made.notes).toEqual([{ tone: 'ok', title: 'Saved', detail: 'All good.' }, { tone: 'error', title: 'Failed', detail: undefined }]);
    expect(host.format.relativeTime(0, 1)).toBe('just now');
    expect(host.format.fullTime(0)).toBe('today');
    // the fake page is never live: refreshing is the test's own business
    host.live(() => { throw new Error('never refreshed'); }, 1_000);
    await expect(host.openChat({ title: 'A chat' })).resolves.toBeUndefined();
    expect(() => host.runs({ title: () => 'Runs' })).toThrow('the fake host runs nothing');
    expect(host.inbox.byRun(RunId.parse('run_1'))).toBeUndefined();
    await expect(host.inbox.load([])).resolves.toBeUndefined();
    await flushPromises();
  });
});
