/**
 * Sign-in hand-offs: a finished sign-in is kept under a one-time code that only the browser holding its cookie can
 * swap for the tokens, once, before it expires; and the cookie and sign-in page helpers that go with them.
 */
import { describe, expect, it } from 'vitest';
import { SIGN_IN_HANDOFF_COOKIE, SIGN_IN_HANDOFF_KEY, type Tokens, type UserView } from '@fnloom/core';
import { clearCookie, HANDOFF_TTL, safeNext, setCookie, SIGN_IN_REDEEM_PATH, SignInHandoffs, signInPage } from './handoff.ts';

// eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- the hand-offs only keep and give back the tokens
const tokens = (access: string): Tokens => ({ access, refresh: `${access}-refresh`, expiresIn: 60, user: {} as UserView });

/** The code a hand-off put in its location's fragment. */
const codeOf = (location: string): string => new URLSearchParams(location.split('#')[1]).get(SIGN_IN_HANDOFF_KEY) ?? '';

describe('sign-in hand-offs', () => {
  it('swap a code for its tokens once, only with the cookie that came with it, and only before it expires', () => {
    const state = { now: 1_000 };
    const handoffs = new SignInHandoffs({ clock: () => state.now, hubUrl: 'https://hub.example', key: Buffer.alloc(32, 7) });
    const first = handoffs.issue(tokens('a'), '/chats');
    expect(first.location.startsWith('/sign-in?next=%2Fchats#signin=')).toBe(true);
    expect(first.cookie).toMatchObject({ name: SIGN_IN_HANDOFF_COOKIE, path: SIGN_IN_REDEEM_PATH, maxAge: HANDOFF_TTL / 1000, secure: true });
    const second = handoffs.issue(tokens('b'));
    expect(second.location.startsWith('/sign-in#signin=')).toBe(true);

    // another browser's cookie, or none, doesn't redeem it
    expect(handoffs.redeem(codeOf(first.location), second.cookie.value)).toBeUndefined();
    expect(handoffs.redeem(codeOf(first.location), undefined)).toBeUndefined();
    expect(handoffs.redeem(codeOf(first.location), first.cookie.value)?.access).toBe('a');
    // spent
    expect(handoffs.redeem(codeOf(first.location), first.cookie.value)).toBeUndefined();

    // too late
    state.now += HANDOFF_TTL;
    expect(handoffs.redeem(codeOf(second.location), second.cookie.value)).toBeUndefined();
  });

  it('marks the cookie Secure only on an https hub', () => {
    const handoffs = new SignInHandoffs({ clock: () => 1, hubUrl: 'http://192.168.1.2:4300' });
    const issued = handoffs.issue(tokens('c'));
    expect(issued.cookie.secure).toBe(false);
    expect(handoffs.redeem(codeOf(issued.location), issued.cookie.value)?.access).toBe('c');
  });

  it('write and clear cookies, and keep the next page inside the app', () => {
    expect(setCookie({ name: 'n', value: 'a b', path: '/p', maxAge: 60, secure: true })).toBe('n=a%20b; Path=/p; Max-Age=60; HttpOnly; SameSite=Lax; Secure');
    expect(setCookie({ name: 'n', value: 'v', path: '/', maxAge: 1, secure: false })).toBe('n=v; Path=/; Max-Age=1; HttpOnly; SameSite=Lax');
    expect(clearCookie('n', '/p')).toBe('n=; Path=/p; Max-Age=0; HttpOnly; SameSite=Lax');

    expect(safeNext('/chats/1')).toBe('/chats/1');
    expect(safeNext('//evil.example')).toBeUndefined();
    expect(safeNext('/\\evil.example')).toBeUndefined();
    expect(safeNext('https://evil.example')).toBeUndefined();
    expect(safeNext(null)).toBeUndefined();
    expect(safeNext(undefined)).toBeUndefined();

    expect(signInPage({})).toBe('/sign-in');
    expect(signInPage({ problem: 'denied' })).toBe('/sign-in?problem=denied');
    expect(signInPage({ next: '/a', problem: 'x' })).toBe('/sign-in?next=%2Fa&problem=x');
    expect(signInPage({ next: '//elsewhere' })).toBe('/sign-in');
  });
});
