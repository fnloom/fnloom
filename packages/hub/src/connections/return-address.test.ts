/**
 * The return address fnloom.com sends a person back to: the hub's https address when it was given one, the browser's
 * own address when fnloom.com takes it (https, or this computer), else the hub's https address on the browser's
 * network, and none when https is off.
 */
import { describe, expect, it } from 'vitest';
import { acceptedReturn, fnloomReturnBase, knownOrigin } from './return-address.ts';

const LINKS = ['https://192.168.50.115:4420/', 'https://100.114.88.91:4420/'];

describe('the fnloom.com return address', () => {
  it('takes https anywhere and plain http on this computer only', () => {
    expect(acceptedReturn('https://192.168.50.115:4420/connect/callback')).toBe(true);
    expect(acceptedReturn('http://localhost:4420/connect/callback')).toBe(true);
    expect(acceptedReturn('http://127.0.0.1:4420/x')).toBe(true);
    expect(acceptedReturn('http://192.168.50.115:4420/connect/callback')).toBe(false);
    expect(acceptedReturn('not a url')).toBe(false);
  });

  it('uses FNLOOM_URL when it is https, whatever the browser used', () => {
    expect(fnloomReturnBase('https://hub.example.com', 'http://192.168.50.115:4420', LINKS)).toBe('https://hub.example.com');
  });

  it('uses the browser\'s own address when fnloom.com takes it', () => {
    expect(fnloomReturnBase('http://192.168.50.115:4420', 'http://localhost:4420', LINKS)).toBe('http://localhost:4420');
    expect(fnloomReturnBase('http://192.168.50.115:4420', 'https://100.114.88.91:4420', LINKS)).toBe('https://100.114.88.91:4420');
  });

  it('moves a browser on plain http on the network to the hub\'s https address with the same host', () => {
    expect(fnloomReturnBase('http://192.168.50.115:4420', 'http://100.114.88.91:4420', LINKS)).toBe('https://100.114.88.91:4420');
    // a host the hub doesn't know (a forged Host header) is never used: the hub's own address is
    expect(fnloomReturnBase('http://192.168.50.115:4420', 'http://studio.lan:4420', LINKS)).toBe('https://192.168.50.115:4420');
    expect(fnloomReturnBase('http://192.168.50.115:4420', 'https://evil.example', LINKS)).toBe('https://192.168.50.115:4420');
    // no browser address: FNLOOM_URL's
    expect(fnloomReturnBase('http://192.168.50.115:4420', undefined, LINKS)).toBe('https://192.168.50.115:4420');
  });

  it('takes a browser origin only on a host the hub knows', () => {
    expect(knownOrigin('https://evil.example', 'http://192.168.50.115:4420', LINKS)).toBeUndefined();
    expect(knownOrigin('http://user@192.168.50.115:4420', 'http://192.168.50.115:4420', LINKS)).toBeUndefined();
    expect(knownOrigin('http://192.168.50.115:4420', 'http://localhost:4420', LINKS)).toBe('http://192.168.50.115:4420');
    expect(knownOrigin('http://127.0.0.1:4420', 'http://192.168.50.115:4420', [])).toBe('http://127.0.0.1:4420');
  });

  it('has none when https is off', () => {
    expect(fnloomReturnBase('http://192.168.50.115:4420', 'http://192.168.50.115:4420', [])).toBeUndefined();
  });
});
