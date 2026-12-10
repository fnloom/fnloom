/**
 * Windows Firewall and the local hub: the check reads (without administrator rights) whether the firewall is on for
 * the networks the computer is on and what rules apply to the hub's Node.js; adding the rule runs an elevated
 * PowerShell with its script encoded, then reads again.
 */
import { describe, expect, it } from 'vitest';
import { allowFirewall, allowFirewallCommand, encoded, FIREWALL_RULE, firewallCheckScript, firewallState, quoted, readFirewall, type RunCommand } from './firewall.ts';

const NODE = 'C:\\Users\\Ann\\AppData\\Local\\Programs\\fnloom-desktop\\resources\\runtime\\node\\node.exe';

describe('the firewall check', () => {
  it('is open when the firewall is off for every network the computer is on', () => {
    expect(readFirewall('{"rules":[],"networks":["Private","Private"],"on":[]}')).toBe('open');
  });

  it('is blocked when it is on and nothing lets the hub in, or a rule blocks it', () => {
    expect(readFirewall('{"rules":[],"networks":"Private","on":"Private"}')).toBe('blocked');
    expect(readFirewall('{"rules":{"action":"Allow","profile":"Public"},"networks":"Private","on":"Private"}')).toBe('blocked');
    expect(readFirewall('{"rules":[{"action":"Allow","profile":"Private"},{"action":"Block","profile":"Any"}],"networks":"Private","on":"Private"}')).toBe('blocked');
  });

  it('is open when a rule lets the hub in on each network that has the firewall on', () => {
    expect(readFirewall('{"rules":{"action":"Allow","profile":"Domain, Private"},"networks":["Private"],"on":["Private"]}')).toBe('open');
    expect(readFirewall('{"rules":[{"action":"Allow","profile":"Any"}],"networks":["Public"],"on":["Public"]}')).toBe('open');
  });

  it('finds its JSON among other lines PowerShell writes', () => {
    expect(readFirewall('#< CLIXML\n{"rules":[],"on":["Private"]}\n<Objs Version="1.1.0.1"></Objs>')).toBe('blocked');
  });

  it('can\'t tell from output that isn\'t its JSON', () => {
    expect(readFirewall('Get-NetConnectionProfile : Access is denied.')).toBe('unknown');
  });

  it('asks PowerShell about the hub\'s own program, and only on Windows', async () => {
    const calls: Array<readonly string[]> = [];
    const run: RunCommand = (command, args) => { calls.push([command, ...args]); return Promise.resolve({ code: 0, output: '{"on":["Private"],"rules":[]}' }); };
    expect(await firewallState(NODE, 'darwin', run)).toBe('open');
    expect(calls).toHaveLength(0);
    expect(await firewallState(NODE, 'win32', run)).toBe('blocked');
    expect(calls[0]?.[0]).toBe('powershell.exe');
    // encoded, so no quoting has to survive the command line
    expect(calls[0]?.slice(-2)).toEqual(['-EncodedCommand', encoded(firewallCheckScript(NODE))]);
    expect(firewallCheckScript("C:\\O'Brien\\node.exe")).toContain("-Program 'C:\\O''Brien\\node.exe'");
    // PowerShell reads curly quotes as quotes too: each is doubled, so a path can't end the string early
    expect(quoted('C:\\Ann\u2019s; calc\u2018 x')).toBe("'C:\\Ann\u2019\u2019s; calc\u2018\u2018 x'");
    const failing: RunCommand = () => Promise.resolve({ code: 1, output: 'denied' });
    expect(await firewallState(NODE, 'win32', failing)).toBe('unknown');
  });
});

describe('allowing the hub through', () => {
  it('runs an elevated PowerShell whose encoded script adds the rule for private and work networks', () => {
    const { command, args } = allowFirewallCommand(NODE, 4420);
    expect(command).toBe('powershell.exe');
    const outer = args.at(-1) ?? '';
    expect(outer).toMatch(/^Start-Process -FilePath powershell\.exe -Verb RunAs -Wait /);
    const encoded = /-EncodedCommand ([A-Za-z0-9+/=]+)/.exec(outer)?.[1] ?? '';
    const inner = Buffer.from(encoded, 'base64').toString('utf16le');
    expect(inner).toContain(`New-NetFirewallRule -DisplayName '${FIREWALL_RULE}'`);
    expect(inner).toContain(`-Program '${NODE}'`);
    expect(inner).toContain('-Protocol TCP -LocalPort 4420 -Profile Private,Domain');
    expect(() => allowFirewallCommand(NODE, 0)).toThrow();
    expect(inner).toContain('-Direction Inbound -Action Allow');
  });

  it('reads the state again after the prompt, whatever it answered', async () => {
    let added = false;
    const run: RunCommand = (_command, args) => {
      if ((args.at(-1) ?? '').startsWith('Start-Process')) { added = true; return Promise.resolve({ code: 0, output: '' }); }
      return Promise.resolve({ code: 0, output: added ? '{"on":["Private"],"rules":{"action":"Allow","profile":"Domain, Private"}}' : '{"on":["Private"],"rules":[]}' });
    };
    expect(await allowFirewall(NODE, 4420, run)).toBe('open');
    const refused: RunCommand = (_command, args) => ((args.at(-1) ?? '').startsWith('Start-Process') ? Promise.reject(new Error('cancelled')) : Promise.resolve({ code: 0, output: '{"on":["Private"],"rules":[]}' }));
    expect(await allowFirewall(NODE, 4420, refused)).toBe('blocked');
  });
});
