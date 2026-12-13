/** The caller problems execution tells the model (`errors.ts`): naming an account the person hasn't connected. */
import { describe, expect, it } from 'vitest';
import { noAccount } from './errors.ts';

describe('an account the person has none of', () => {
  it('lists the accounts they may name, as a caller problem the model can retry', () => {
    const error = noAccount('mail/send', { page: 'Connections', named: 'work', accounts: ['home', 'school'] });
    expect(error).toMatchObject({ class: 'caller', code: 'unknown-account', data: { accounts: ['home', 'school'] } });
    expect(error.message).toBe('mail/send acts as one of your accounts, and "work" isn\'t one of them. You have these accounts: home, school. Name one of those, or leave the account out for your default; more are added on the Connections page.');
  });

  it('says when no account is connected yet', () => {
    const error = noAccount('mail/send', { page: 'Connections', named: 'work', accounts: [] });
    expect(error.data).toEqual({ accounts: [] });
    expect(error.message).toContain('You have no accounts connected yet.');
  });
});
