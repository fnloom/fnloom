/** A marketplace listing's details, worked out from a contract: scopes in words, modes, config fields and screenshots. */
import { describe, expect, it } from 'vitest';
import { dataUrl, declaredFnMode, marketplaceDetailsOf, scopeWords, screenshotType, signInOf } from './marketplace-details.ts';
import { Manifest } from './manifest.ts';

describe('marketplace details', () => {
  it('puts known scopes in words, and names an unknown one by its last part', () => {
    expect(scopeWords('google', 'https://www.googleapis.com/auth/calendar.events')).toBe('See, add, change and delete events in your calendars');
    expect(scopeWords('microsoft', 'https://graph.microsoft.com/Calendars.ReadWrite')).toBe('See, add, change and delete events in your calendars');
    expect(scopeWords('microsoft', 'offline_access')).toBe('Stay signed in until you disconnect it');
    expect(scopeWords('github', 'repo')).toBe('See and change your repositories, private ones too');
    expect(scopeWords('google', 'https://mail.google.com/')).toBe('Read, send and delete all your email');
    expect(scopeWords('gitlab', 'write_wiki')).toBe('Use "write_wiki" in your GitLab account');
  });

  it('says a sign-in that needs a restricted scope signs in only through the hub\'s own app', () => {
    expect(signInOf({ provider: 'google', scopes: ['https://www.googleapis.com/auth/gmail.readonly'] }, 'Mail').ownAppOnly).toBe(true);
    const drive = signInOf({ provider: 'google', scopes: ['https://www.googleapis.com/auth/drive.readonly'], fnloomScopes: ['https://www.googleapis.com/auth/drive.file'] }, 'Drive');
    expect(drive.ownAppOnly).toBe(false);
    expect(drive.connectScopes?.map((one) => one.words)).toEqual(['See and change only the Drive files you pick or it makes']);
  });

  it('works out a fn\'s mode from its effects, its read tag and what it removes in the hub', () => {
    expect(declaredFnMode({ kind: 'native', tags: ['read'] })).toBe('read');
    expect(declaredFnMode({ kind: 'native', tags: [] })).toBe('write');
    expect(declaredFnMode({ kind: 'hub/llm', tags: [] })).toBe('read');
    expect(declaredFnMode({ kind: 'native', tags: ['read'], effects: { registry: [{ thing: 'fns', action: 'remove' }] } })).toBe('delete');
    expect(declaredFnMode({ kind: 'native', tags: [], effects: { mode: 'read', keeps: ['resources'], registry: [{ thing: 'resources', action: 'create' }] } })).toBe('read');
  });

  it('lists config fields with whether each is required or secret, and keeps the package\'s README and screenshots', () => {
    const contract = Manifest.parse({
      name: 'notes', version: '1.0.0', description: 'Notes.', hash: 'h', types: [], settings: [], attachments: [], kinds: [], fns: [], context: [], hooks: [], mentions: [], sectioners: [], actions: [],
      events: [], resources: false, requires: ['hub', 'web'], grants: { hub: [], network: ['api.notes.example'] }, configSecrets: ['apiKey'],
      config: { name: 'obj', props: { apiKey: { docs: 'The key.\n\nMore.', type: { name: 'text' } }, maxNotes: { type: { name: 'optional', generic: { T: { name: 'num' } } } } } },
    });
    const details = marketplaceDetailsOf(contract, { version: '1.0.0', description: '', readme: '  # Notes\n', screenshots: [{ title: 'Config page', path: 'marketplace/a.png', src: 'data:image/png;base64,' }], permissions: { childProcess: true } });
    expect(details.config.fields).toEqual([
      { name: 'Api key', about: 'The key.', required: true, secret: true },
      { name: 'Max notes', about: '', required: false, secret: false },
    ]);
    expect(details).toMatchObject({ description: 'Notes.', readme: '# Notes', requires: ['web'], hosts: ['api.notes.example'], permissions: ['Start other programs'], contract: true });
    expect(marketplaceDetailsOf(undefined, { version: '2.0.0', description: 'Bare.' })).toMatchObject({ contract: false, groups: [], version: '2.0.0' });
  });

  it('knows a screenshot by its ending and makes a data URL of it', () => {
    expect(screenshotType('marketplace/a.PNG')).toBe('image/png');
    expect(screenshotType('marketplace/a.gif')).toBeUndefined();
    expect(dataUrl(new Uint8Array([104, 105]), 'text/plain')).toBe('data:text/plain;base64,aGk=');
  });
});
