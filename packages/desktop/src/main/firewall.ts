/**
 * Windows Firewall and the local hub. The app is installed for the person only (no administrator), and the hub is
 * started hidden (by the app or the background service), so Windows may never ask "allow access?" for the runtime's
 * Node.js: with the firewall on for the network the computer is on and no rule letting that program in, a phone on
 * the same Wi-Fi gets no answer from the hub. The start page checks (no administrator needed to read the rules) and,
 * when phones would be blocked, offers to add the rule; adding it asks Windows for administrator rights (its UAC
 * prompt). Everything that runs a command goes through `run`, so the commands are tested without Windows.
 */

import { z } from 'zod';

/** Runs a program and answers its exit code and output (stdout and stderr). */
export type RunCommand = (command: string, args: readonly string[]) => Promise<{ code: number; output: string }>;

/**
 * What the firewall does to phones reaching the hub: `open` (off for the networks the computer is on, or a rule lets
 * the hub's program in), `blocked` (on, and nothing lets it in, or a rule blocks it), `unknown` (couldn't tell).
 */
export type FirewallState = 'open' | 'blocked' | 'unknown';

/** The rule's name, as Windows Defender Firewall lists it. */
export const FIREWALL_RULE = 'fnloom hub';

/** A PowerShell single-quoted string: every quote PowerShell reads as one (', ‘, ’, ‚, ‛) doubled. */
export function quoted(text: string): string {
  return `'${text.replace(/['\u2018\u2019\u201A\u201B]/g, (quote) => quote + quote)}'`;
}

/** A script as `-EncodedCommand` takes it. */
export function encoded(script: string): string {
  return Buffer.from(script, 'utf16le').toString('base64');
}

/**
 * The PowerShell that reads the state, without administrator rights: whether the firewall is on for the profiles of
 * the networks the computer is connected to, and the enabled inbound rules for `program`. It prints one line of JSON.
 */
export function firewallCheckScript(program: string): string {
  return [
    "$ErrorActionPreference = 'Stop'",
    "$ProgressPreference = 'SilentlyContinue'",
    '$kinds = @(Get-NetConnectionProfile | ForEach-Object { [string]$_.NetworkCategory } | ForEach-Object { if ($_ -eq \'DomainAuthenticated\') { \'Domain\' } else { $_ } })',
    '$on = @(Get-NetFirewallProfile | Where-Object { $kinds -contains $_.Name -and $_.Enabled } | ForEach-Object { $_.Name })',
    `$rules = @(Get-NetFirewallApplicationFilter -Program ${quoted(program)} -ErrorAction SilentlyContinue | Get-NetFirewallRule | Where-Object { $_.Enabled -eq 'True' -and $_.Direction -eq 'Inbound' } | ForEach-Object { @{ action = [string]$_.Action; profile = [string]$_.Profile } })`,
    '@{ networks = $kinds; on = $on; rules = $rules } | ConvertTo-Json -Compress -Depth 4',
  ].join('; ');
}

/** A rule as the check prints it. */
const Rule = z.object({ action: z.string().optional(), profile: z.string().optional() });
/** What the check printed: PowerShell writes a list of one as the item itself, and an empty list as nothing or null. */
const Checked = z.object({
  on: z.union([z.array(z.string()), z.string(), z.null()]).optional(),
  rules: z.union([z.array(Rule), Rule, z.null()]).optional(),
});

/** A JSON value PowerShell wrote as a single item or a list, as a list. */
function list<T>(value: T[] | T | null | undefined): T[] {
  return value === undefined || value === null ? [] : Array.isArray(value) ? value : [value];
}

/** Whether a rule's profile list (`Any`, `Private`, `Domain, Private`…) covers `profile`. */
function covers(ruleProfile: string | undefined, profile: string): boolean {
  if (ruleProfile === undefined || ruleProfile === '' || ruleProfile === 'Any') return true;
  return ruleProfile.split(/[,\s]+/).includes(profile);
}

/** The state from what the check printed. */
export function readFirewall(output: string): FirewallState {
  let checked: z.infer<typeof Checked>;
  try {
    // the JSON line; PowerShell may add its own lines (progress records) around it
    const line = output.split(/\r?\n/).map((one) => one.trim()).findLast((one) => one.startsWith('{')) ?? '';
    const parsed = Checked.safeParse(JSON.parse(line));
    if (!parsed.success) return 'unknown';
    checked = parsed.data;
  } catch { return 'unknown'; }
  const on = list(checked.on);
  // the firewall is off for every network the computer is on: nothing to let in
  if (on.length === 0) return 'open';
  const rules = list(checked.rules);
  for (const profile of on) {
    const applying = rules.filter((rule) => covers(rule.profile, profile));
    if (applying.some((rule) => rule.action === 'Block')) return 'blocked';
    if (!applying.some((rule) => rule.action === 'Allow')) return 'blocked';
  }
  return 'open';
}

/** Read the firewall's state for `program` (Windows only; elsewhere `open`). */
export async function firewallState(program: string, platform: NodeJS.Platform, run: RunCommand): Promise<FirewallState> {
  if (platform !== 'win32') return 'open';
  try {
    // encoded (UTF-16LE, base64): no quoting of the path has to survive the command line, whatever it holds
    const { code, output } = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded(firewallCheckScript(program))]);
    return code === 0 ? readFirewall(output) : 'unknown';
  } catch {
    return 'unknown';
  }
}

/**
 * The command that adds the rule, run elevated: PowerShell starts another PowerShell as administrator (Windows shows
 * its UAC prompt) that replaces any rule of that name with one letting `program` in on the hub's TCP `port` (its http
 * and https both) only, on private and work networks. Public networks (a café's Wi-Fi) stay closed.
 */
export function allowFirewallCommand(program: string, port: number): { command: string; args: string[] } {
  if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error(`not a port: ${String(port)}`);
  const inner = [
    `Remove-NetFirewallRule -DisplayName ${quoted(FIREWALL_RULE)} -ErrorAction SilentlyContinue`,
    `New-NetFirewallRule -DisplayName ${quoted(FIREWALL_RULE)} -Description ${quoted('Lets phones and other computers on this network use the fnloom hub.')} -Direction Inbound -Action Allow -Program ${quoted(program)} -Protocol TCP -LocalPort ${String(port)} -Profile Private,Domain | Out-Null`,
  ].join('; ');
  // the elevated PowerShell gets its script encoded (UTF-16LE, base64), so no quoting has to survive two command lines
  const elevated = `Start-Process -FilePath powershell.exe -Verb RunAs -Wait -WindowStyle Hidden -ArgumentList ${quoted(`-NoProfile -NonInteractive -EncodedCommand ${encoded(inner)}`)}`;
  return { command: 'powershell.exe', args: ['-NoProfile', '-NonInteractive', '-Command', elevated] };
}

/** Add the rule (asking for administrator rights), then read the state again. */
export async function allowFirewall(program: string, port: number, run: RunCommand): Promise<FirewallState> {
  const { command, args } = allowFirewallCommand(program, port);
  // a refused UAC prompt fails the command: the state read after says what is so
  await run(command, args).catch(() => undefined);
  return firewallState(program, 'win32', run);
}
