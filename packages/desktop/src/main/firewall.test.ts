/**
 * Windows Firewall and the local hub: the check reads (without administrator rights) whether the firewall is on for
 * the networks the computer is on and what rules apply to the hub's Node.js; adding the rule runs an elevated
 * PowerShell with its script encoded, then reads again.
 */
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  allowFirewall, allowFirewallCommand, encoded, FIREWALL_RULE, firewallCheckScript, firewallState, keepFirewallRule, quoted, readFirewall,
  removeFirewallCommandLine, type RunCommand,
} from './firewall.ts';
import { readInstallerChoices, takeInstallerChoices } from './installer-choices.ts';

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

  it("counts only rules that reach the hub's TCP port", () => {
    const on = (rules: string): string => `{"on":["Private"],"rules":${rules}}`;
    // the app's rule from before the hub moved from 4420 to 4421
    const old = on('{"action":"Allow","profile":"Domain, Private","protocol":"TCP","ports":"4420"}');
    expect(readFirewall(old, 4420)).toBe('open');
    expect(readFirewall(old, 4421)).toBe('blocked');
    // UDP only
    expect(readFirewall(on('{"action":"Allow","profile":"Private","protocol":"UDP","ports":"Any"}'), 4421)).toBe('blocked');
    // ranges and lists
    expect(readFirewall(on('{"action":"Allow","profile":"Private","protocol":"TCP","ports":["80","4400-4500"]}'), 4421)).toBe('open');
    expect(readFirewall(on('{"action":"Allow","profile":"Private","protocol":"TCP","ports":["80","4400-4420"]}'), 4421)).toBe('blocked');
    // a whole-program rule (any protocol, any port: what Windows' own "allow access?" adds) does let the hub in
    expect(readFirewall(on('{"action":"Allow","profile":"Private","protocol":"Any","ports":["Any"]}'), 4421)).toBe('open');
    // a block on another port doesn't block the hub's; one on its port does
    expect(readFirewall(on('[{"action":"Allow","profile":"Private","protocol":"TCP","ports":"4421"},{"action":"Block","profile":"Any","protocol":"TCP","ports":"4420"}]'), 4421)).toBe('open');
    expect(readFirewall(on('[{"action":"Allow","profile":"Private","protocol":"TCP","ports":"4421"},{"action":"Block","profile":"Any","protocol":"TCP","ports":"4421"}]'), 4421)).toBe('blocked');
  });

  it('reads each rule\'s protocol and ports, and checks them for the port asked about', async () => {
    expect(firewallCheckScript(NODE)).toContain('Get-NetFirewallPortFilter');
    const run: RunCommand = () => Promise.resolve({ code: 0, output: '{"on":["Private"],"rules":{"action":"Allow","profile":"Private","protocol":"TCP","ports":"4420"}}' });
    expect(await firewallState(NODE, 'win32', run, 4420)).toBe('open');
    expect(await firewallState(NODE, 'win32', run, 4421)).toBe('blocked');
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

/** A pretend Windows: the firewall is on for a private network, and an added rule lets the hub in. */
function windows(rule: 'none' | 'allow' = 'none', grant = true): { run: RunCommand; added: number[] } {
  const added: number[] = [];
  let state = rule;
  const run: RunCommand = (_command, args) => {
    const last = args.at(-1) ?? '';
    if (last.startsWith('Start-Process')) {
      if (!grant) return Promise.reject(new Error('cancelled'));
      const inner = Buffer.from(/-EncodedCommand ([A-Za-z0-9+/=]+)/.exec(last)?.[1] ?? '', 'base64').toString('utf16le');
      added.push(Number(/-LocalPort (\d+)/.exec(inner)?.[1]));
      state = 'allow';
      return Promise.resolve({ code: 0, output: '' });
    }
    return Promise.resolve({ code: 0, output: state === 'allow' ? '{"on":["Private"],"rules":{"action":"Allow","profile":"Domain, Private"}}' : '{"on":["Private"],"rules":[]}' });
  };
  return { run, added };
}

describe("the installer's choice", () => {
  it('is read once from the file the installer wrote, which goes', () => {
    const folder = mkdtempSync(join(tmpdir(), 'fnloom-installer-'));
    const file = join(folder, 'installer.json');
    // the text build/installer.nsh writes with both pages answered
    writeFileSync(file, '{"background":true,"firewall":true}');
    expect(takeInstallerChoices(file)).toEqual({ background: true, firewall: true });
    expect(existsSync(file)).toBe(false);
    expect(takeInstallerChoices(file)).toEqual({});
    expect(readInstallerChoices('{"background":false}')).toEqual({ background: false });
    expect(readInstallerChoices('not json')).toEqual({});
  });

  it('adds the rule for the port the hub actually got, asking Windows once', async () => {
    const { run, added } = windows();
    // the installer's choice; the hub moved from 4420 to 4421 (4420 was taken)
    const kept = await keepFirewallRule({ wanted: true }, { program: NODE, port: 4421, platform: 'win32', network: true, run });
    expect(added).toEqual([4421]);
    expect(kept).toEqual({ choice: { port: 4421 }, state: 'open' });
    // the next start, same port: nothing to do
    expect(await keepFirewallRule(kept.choice, { program: NODE, port: 4421, platform: 'win32', network: true, run })).toEqual({ choice: { port: 4421 } });
    expect(added).toEqual([4421]);
  });

  it("moves the app's rule when the hub's port moves", async () => {
    const { run, added } = windows('allow');
    const kept = await keepFirewallRule({ port: 4420 }, { program: NODE, port: 4425, platform: 'win32', network: true, run });
    expect(added).toEqual([4425]);
    expect(kept.choice).toEqual({ port: 4425 });
  });

  it('asks nothing when the firewall already lets the hub in, off Windows, or with the hub on this computer only', async () => {
    const open = windows('allow');
    expect(await keepFirewallRule({ wanted: true }, { program: NODE, port: 4420, platform: 'win32', network: true, run: open.run })).toEqual({ choice: {}, state: 'open' });
    expect(open.added).toEqual([]);
    const blocked = windows();
    expect(await keepFirewallRule({ wanted: true }, { program: NODE, port: 4420, platform: 'darwin', network: true, run: blocked.run })).toEqual({ choice: { wanted: true } });
    // kept for when the network choice is turned on
    expect(await keepFirewallRule({ wanted: true }, { program: NODE, port: 4420, platform: 'win32', network: false, run: blocked.run })).toEqual({ choice: { wanted: true } });
    expect(await keepFirewallRule({}, { program: NODE, port: 4420, platform: 'win32', network: true, run: blocked.run })).toEqual({ choice: {} });
    expect(blocked.added).toEqual([]);
  });

  it("doesn't ask again after the person said no to Windows", async () => {
    const { run } = windows('none', false);
    expect(await keepFirewallRule({ wanted: true }, { program: NODE, port: 4420, platform: 'win32', network: true, run })).toEqual({ choice: {}, state: 'blocked' });
  });
});

describe('uninstalling', () => {
  const line = removeFirewallCommandLine();
  const outer = /-Command "(.*)"$/.exec(line)?.[1] ?? '';

  it('looks for the rule without administrator rights and asks Windows only when there is one', () => {
    expect(line).toMatch(/^powershell\.exe -NoProfile -NonInteractive -WindowStyle Hidden -Command "if /);
    expect(outer).toMatch(new RegExp(`^if \\(Get-NetFirewallRule -DisplayName '${FIREWALL_RULE}' -ErrorAction SilentlyContinue\\) \\{ Start-Process -FilePath powershell\\.exe -Verb RunAs -Wait `));
    const inner = Buffer.from(/-EncodedCommand ([A-Za-z0-9+/=]+)'/.exec(outer)?.[1] ?? '', 'base64').toString('utf16le');
    expect(inner).toBe(`Remove-NetFirewallRule -DisplayName '${FIREWALL_RULE}' -ErrorAction SilentlyContinue`);
    // NSIS reads $ as its own variables, a " would end the line, and its strings hold 1024 characters
    expect(outer).not.toMatch(/[$"]/);
    expect(line.length).toBeLessThan(1024);
  });

  it('is what the Windows uninstaller runs', () => {
    const nsh = readFileSync(join(import.meta.dirname, '..', '..', 'build', 'installer.nsh'), 'utf8');
    expect(nsh).toContain(`!define FNLOOM_REMOVE_FIREWALL \`${line}\``);
    expect(nsh).toContain('nsExec::Exec `${FNLOOM_REMOVE_FIREWALL}`');
    // the install page records the choice for the app (installer-choices.ts reads it)
    expect(nsh).toContain('Let phones and other devices on my network connect (adds a Windows Firewall rule)');
    expect(nsh).toContain('\'$fnloomChoices"firewall":true\'');
  });
});
