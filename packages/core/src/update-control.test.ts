import { describe, expect, it } from 'vitest';
import {
  CONTROL_COMMANDS, CapabilityClaims, CheckFacts, ControlRequest, ControlResponse, Probe, RuntimeDescriptor, UpdateAsk, UpdateSettings, commandRule, grantCapabilities, isDeniedTable, worstLevel,
} from './update-control.ts';

describe('update control', () => {
  it('knows each command, its endpoint and capability', () => {
    expect(commandRule('backup.make')).toEqual({ endpoint: 'hub', capability: 'backup', mutates: true });
    expect(commandRule('instance.start')?.endpoint).toBe('launcher');
    expect(commandRule('shell.exec')).toBeUndefined();
    expect(commandRule('toString')).toBeUndefined();
    expect(Object.keys(CONTROL_COMMANDS).length).toBeGreaterThan(20);
  });

  it('grants the standard set, never data access without a yes, and always read and progress', () => {
    expect(grantCapabilities(['intake', 'backup']).granted).toEqual(['read', 'intake', 'backup', 'progress']);
    expect(grantCapabilities(['db.write'])).toEqual({ granted: ['read', 'progress'], refused: ['db.write'] });
    expect(grantCapabilities(['db.read'], { allowData: true }).granted).toContain('db.read');
    expect(grantCapabilities(['db.read'], { ceiling: ['db.read'] }).refused).toEqual(['db.read']);
    expect(grantCapabilities(['root', 'instances'], { ceiling: ['read'] }).refused).toEqual(['root', 'instances']);
  });

  it('denies secret tables', () => {
    expect(isDeniedTable('secrets')).toBe(true);
    expect(isDeniedTable('sessions')).toBe(false);
  });

  it('takes the worst level', () => {
    expect(worstLevel([])).toBe('pass');
    expect(worstLevel([{ level: 'info' }, { level: 'block' }, { level: 'warn' }])).toBe('block');
  });

  it('parses its wire shapes with defaults', () => {
    expect(ControlRequest.parse({ id: '1', token: 't', command: 'facts.read' })).toEqual({ id: '1', token: 't', command: 'facts.read', args: {}, dryRun: false });
    expect(ControlResponse.parse({ id: '1', ok: false, error: { code: 'X', message: 'no' } }).ok).toBe(false);
    expect(CapabilityClaims.parse({ v: 1, update: 'u', caps: ['read'], iat: 1, exp: 2 }).instances).toEqual(['*']);
    expect(Probe.parse({ id: 'p', op: 'count', table: 'runs' }).timeoutMs).toBe(2000);
    expect(UpdateSettings.parse({})).toEqual({ check: true, autoInstall: false, channel: 'stable', when: 'idle', quietHours: { start: '02:00', end: '05:00' }, dataChanges: 'ask' });
    expect(RuntimeDescriptor.parse({ format: 1, version: '1.0.0' }).env).toEqual({});
    expect(CheckFacts.parse({ hub: { version: '1.0.0', node: '24.0.0', platform: 'linux', arch: 'x64' } }).systems).toEqual([]);
    expect(UpdateAsk.parse({ id: 'a', update: 'u', title: 'Go?', type: { name: 'boolean' }, createdAt: 1 }).status).toBe('open');
  });
});
