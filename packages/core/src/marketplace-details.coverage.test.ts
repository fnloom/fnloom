/**
 * A marketplace listing's details from a contract with API groups, context source kinds and a per-person connection:
 * fns sorted into their groups (the rest under "Other fns"), each source kind and its sign-in, the connect card, and a
 * config that isn't an object type.
 */
import { describe, expect, it } from 'vitest';
import { marketplaceDetailsOf, scopeWords } from './marketplace-details.ts';
import { Manifest } from './manifest.ts';

const fn = (name: string, fields: Record<string, unknown> = {}): Record<string, unknown> => ({
  name, description: `The ${name} fn.\n\nMore about it.`, kind: 'native', args: { name: 'obj', props: {} }, returns: { name: 'any' }, deps: [], handlers: {},
  progress: { type: 'none' }, operations: { cancel: true, pause: false, undo: false, background: true }, display: 'card', limits: {}, visibility: 'both', tags: [], ...fields,
});

const contract = (fields: Record<string, unknown>): Manifest => Manifest.parse({
  name: 'drive', version: '1.0.0', description: 'Drive files.', hash: 'h', types: [], settings: [], attachments: [], kinds: [], fns: [], context: [], hooks: [], mentions: [],
  sectioners: [], actions: [], events: [], resources: false, requires: ['hub'], config: { name: 'obj', props: {} }, ...fields,
});

describe('marketplace details of a grouped contract', () => {
  it('lists fns under their groups, the rest under Other fns, leaving out hidden fns and type methods', () => {
    const details = marketplaceDetailsOf(contract({
      groups: [{ name: 'files', title: 'Files', description: 'Work with files.' }, { name: 'empty', title: 'Empty', description: 'Nothing here.' }],
      fns: [
        fn('list', { group: 'files', tags: ['read'] }), fn('upload', { group: 'files', limits: { cost: 0.5 } }), fn('stray', { group: 'gone' }), fn('loose'),
        fn('hidden', { visibility: 'none' }), fn('File.open'),
      ],
    }), { version: '1.0.0', description: 'Own words.' });
    expect(details.description).toBe('Own words.');
    expect(details.groups.map((group) => [group.name, group.title, group.fns.map((one) => one.name)])).toEqual([
      ['files', 'Files', ['list', 'upload']],
      ['general', 'Other fns', ['stray', 'loose']],
    ]);
    expect(details.groups[0]?.fns).toEqual([
      expect.objectContaining({ name: 'list', description: 'The list fn.', mode: 'read' }),
      expect.objectContaining({ name: 'upload', mode: 'write', cost: 0.5, asPerson: false }),
    ]);
    expect(details.groups[0]?.fns[0]).not.toHaveProperty('cost');
    expect(details.groups[1]?.description).toBe('Fns outside its groups.');
  });

  it('lists each source kind, and a sign-in for each kind that signs in', () => {
    const details = marketplaceDetailsOf(contract({
      sources: {
        'google-drive': { label: 'Google Drive', about: 'Files in Drive.', schedules: ['manual'], connect: { provider: 'google', scopes: ['https://www.googleapis.com/auth/drive.readonly'] } },
        zip: { label: 'Zip', about: 'An uploaded zip.', schedules: ['manual'] },
      },
    }), { version: '1.0.0', description: '' });
    expect(details.sources).toEqual([
      { kind: 'google-drive', label: 'Google Drive', about: 'Files in Drive.' },
      { kind: 'zip', label: 'Zip', about: 'An uploaded zip.' },
    ]);
    expect(details.signIns).toEqual([expect.objectContaining({ provider: 'google', what: 'Google Drive' })]);
    expect(details.connect).toBeUndefined();
  });

  it('shows a connection that is not a provider sign-in as its own card', () => {
    const details = marketplaceDetailsOf(contract({
      fns: [fn('send')],
      connect: { title: 'Your account', description: 'Connect your account.\n\nDetails.', how: { flow: 'oauth' }, settings: { name: 'obj', props: {} }, scope: 'system', fns: { send: { on: true, ask: false } } },
    }), { version: '1.0.0', description: '' });
    expect(details.connect).toEqual({ title: 'Your account', description: 'Connect your account.', how: 'oauth', shared: false });
    expect(details.groups[0]?.fns[0]).toMatchObject({ name: 'send', asPerson: true });
  });

  it('lists no config fields for a config type without fields', () => {
    expect(marketplaceDetailsOf(contract({ config: { name: 'text' } }), { version: '1', description: '' }).config.fields).toEqual([]);
  });
});

describe('scopeWords', () => {
  it('reads the whole Gmail scope however it is written', () => {
    expect(scopeWords('google', 'HTTPS://MAIL.GOOGLE.COM')).toBe('Read, send and delete all your email');
  });
});
