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
 * the networks the computer is connected to, and the enabled inbound rules for `program`, each with its protocol and
 * local ports (so a rule for a port the hub left doesn't count). It prints one line of JSON.
 */
export function firewallCheckScript(program: string): string {
  return [
    "$ErrorActionPreference = 'Stop'",
    "$ProgressPreference = 'SilentlyContinue'",
    '$kinds = @(Get-NetConnectionProfile | ForEach-Object { [string]$_.NetworkCategory } | ForEach-Object { if ($_ -eq \'DomainAuthenticated\') { \'Domain\' } else { $_ } })',
    '$on = @(Get-NetFirewallProfile | Where-Object { $kinds -contains $_.Name -and $_.Enabled } | ForEach-Object { $_.Name })',
    `$rules = @(Get-NetFirewallApplicationFilter -Program ${quoted(program)} -ErrorAction SilentlyContinue | Get-NetFirewallRule | Where-Object { $_.Enabled -eq 'True' -and $_.Direction -eq 'Inbound' } | ForEach-Object { $ports = $_ | Get-NetFirewallPortFilter; @{ action = [string]$_.Action; profile = [string]$_.Profile; protocol = [string]$ports.Protocol; ports = @($ports.LocalPort | ForEach-Object { [string]$_ }) } })`,
    '@{ networks = $kinds; on = $on; rules = $rules } | ConvertTo-Json -Compress -Depth 4',
  ].join('; ');
}

/** A rule as the check prints it. */
const Rule = z.object({
  action: z.string().optional(),
  profile: z.string().optional(),
  /** `TCP`, `UDP`, `Any`…; missing from an older check: any. */
  protocol: z.string().optional(),
  /** Local ports: `Any`, `4420`, `4400-4500`, or keywords (`RPC`…); missing: any. */
  ports: z.union([z.array(z.string()), z.string(), z.null()]).optional(),
});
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

/**
 * Whether a rule applies to the hub's TCP `port`: its protocol is TCP or any, and its local ports are any or include
 * the port. A rule for the whole program (any port, as Windows' own "allow access?" adds) does let the hub in; one
 * for another port (where the hub was before it moved) or for UDP only doesn't. With no port known, every port counts.
 */
function reaches(rule: z.infer<typeof Rule>, port: number | undefined): boolean {
  const protocol = (rule.protocol ?? 'Any').trim();
  if (protocol !== '' && protocol !== 'Any' && protocol.toUpperCase() !== 'TCP' && protocol !== '6') return false;
  if (port === undefined) return true;
  const ports = list(rule.ports).map((one) => one.trim());
  if (ports.length === 0 || ports.includes('Any') || ports.includes('')) return true;
  return ports.some((one) => {
    const range = /^(\d+)\s*-\s*(\d+)$/.exec(one);
    if (range !== null) return Number(range[1]) <= port && port <= Number(range[2]);
    return /^\d+$/.test(one) && Number(one) === port;
  });
}

/** The state from what the check printed, for the hub's TCP `port` (any port when not given). */
export function readFirewall(output: string, port?: number): FirewallState {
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
    const applying = rules.filter((rule) => covers(rule.profile, profile) && reaches(rule, port));
    if (applying.some((rule) => rule.action === 'Block')) return 'blocked';
    if (!applying.some((rule) => rule.action === 'Allow')) return 'blocked';
  }
  return 'open';
}

/** Read the firewall's state for `program` on its TCP `port` (Windows only; elsewhere `open`). */
export async function firewallState(program: string, platform: NodeJS.Platform, run: RunCommand, port?: number): Promise<FirewallState> {
  if (platform !== 'win32') return 'open';
  try {
    // encoded (UTF-16LE, base64): no quoting of the path has to survive the command line, whatever it holds
    const { code, output } = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded(firewallCheckScript(program))]);
    return code === 0 ? readFirewall(output, port) : 'unknown';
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
  return firewallState(program, 'win32', run, port);
}

// ---- the Windows installer's choice ----

/**
 * What the app remembers about the rule (`settings.local.firewall`): `wanted`, the installer's "let phones and other
 * devices connect" box was ticked and the rule isn't added yet; `port`, the port the app's rule lets in (added by the
 * installer's choice or the start page's button), so a hub that moved to another port gets its rule moved too.
 */
export interface FirewallChoice {
  readonly wanted?: boolean | undefined;
  readonly port?: number | undefined;
}

/** Where the hub is, for `keepFirewallRule`. */
export interface FirewallPlace {
  readonly program: string;
  /** The port the hub listens on now. */
  readonly port: number;
  readonly platform: NodeJS.Platform;
  /** Whether the hub listens on the network (else the rule would let nothing in). */
  readonly network: boolean;
  readonly run: RunCommand;
}

/**
 * Once the hub runs (its port known, which may not be the one it had last time): add the rule the installer was asked
 * for, or move the app's rule to the hub's new port. Windows asks for administrator rights (its UAC prompt) only then:
 * a firewall that already lets the hub in needs nothing. A refused prompt isn't asked again (the start page's button
 * stays for that). Answers the choice to remember, and the state read, when one was.
 */
export async function keepFirewallRule(choice: FirewallChoice, place: FirewallPlace): Promise<{ choice: FirewallChoice; state?: FirewallState }> {
  if (place.platform !== 'win32' || !place.network) return { choice };
  if (choice.port !== undefined) {
    if (choice.port === place.port) return { choice };
    const state = await allowFirewall(place.program, place.port, place.run);
    return { choice: state === 'open' ? { port: place.port } : {}, state };
  }
  if (choice.wanted !== true) return { choice };
  const before = await firewallState(place.program, place.platform, place.run, place.port);
  // already open (the firewall is off, or a rule lets it in): no prompt
  if (before === 'open') return { choice: {}, state: before };
  const state = await allowFirewall(place.program, place.port, place.run);
  return { choice: state === 'open' ? { port: place.port } : {}, state };
}

/**
 * What the uninstaller runs (`build/installer.nsh`, best effort): a PowerShell, without administrator rights, that
 * looks for the rule and only when there is one starts an elevated PowerShell (the UAC prompt) to remove it. The
 * looking part is plain text (no `$` or double quote, which NSIS would read), so the line stays well under NSIS's
 * 1024-character strings; the elevated part is encoded. The text in the installer is tested to be this one.
 */
export function removeFirewallCommandLine(): string {
  const inner = `Remove-NetFirewallRule -DisplayName ${quoted(FIREWALL_RULE)} -ErrorAction SilentlyContinue`;
  const outer = `if (Get-NetFirewallRule -DisplayName ${quoted(FIREWALL_RULE)} -ErrorAction SilentlyContinue) { Start-Process -FilePath powershell.exe -Verb RunAs -Wait -WindowStyle Hidden -ArgumentList ${quoted(`-NoProfile -NonInteractive -EncodedCommand ${encoded(inner)}`)} }`;
  return `powershell.exe -NoProfile -NonInteractive -WindowStyle Hidden -Command "${outer}"`;
}
