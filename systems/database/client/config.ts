/**
 * The database system's config page's logic (`DatabaseConfig.vue`): the config a first run starts from, a connection
 * of each kind, the choices in words, what the connection test found in words, and the problems people must fix
 * before saving (in their words, by field path).
 */
import { isAbsolutePath, SECRET_KEPT, type CheckOutcome, type ConfigOption, type ConfigProblems } from '@fnloom/sdk/client-ui/state';
import type { ConfigViewOf } from '@fnloom/sdk';
import type { ConnectionCheckValue, database } from '../shared/index.ts';

/** The database system's config, as the page edits it. */
export type DatabaseConfigValue = NonNullable<ConfigViewOf<typeof database>['config']>;

/** One connection, of any kind. */
export type ConnectionValue = DatabaseConfigValue['connection'];

/** A connection's kind. */
export type ConnectionKind = ConnectionValue['kind'];

/** The config a first run starts from: a new SQLite file the chat may fill and shape (each change approved), for everyone. */
export const EMPTY_CONFIG: DatabaseConfigValue = {
  label: '', connection: { kind: 'sqlite-new', path: 'data.db' }, data: 'read-write', schema: 'allowed', enrich: { on: false }, audience: { visibility: 'public', with: [] },
};

/** A fresh connection of a kind. */
export function newConnection(kind: ConnectionKind): ConnectionValue {
  switch (kind) {
    case 'sqlite-new': return { kind, path: 'data.db' };
    case 'sqlite-file': return { kind, path: '' };
    case 'postgres': return { kind, url: '' };
    case 'sqlserver': return { kind, host: '', database: '', user: '', password: '' };
  }
}

/** A SQL Server connection. */
type SqlServerValue = Extract<ConnectionValue, { kind: 'sqlserver' }>;

/** The host names of this machine (the driver's `LOCAL_HOSTS`). */
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

/** Whether a SQL Server's certificate is taken as it is: as chosen, else only for a server on this machine (as the driver does). */
export function trustsCertificate(connection: SqlServerValue): boolean {
  return connection.trustServerCertificate ?? LOCAL_HOSTS.has(connection.host.trim().toLowerCase());
}

/** A SQL Server connection with its certificate authority file, or none when the text is empty. */
export function withCaFile(connection: SqlServerValue, text: string): SqlServerValue {
  const { caFile: _old, ...rest } = connection;
  return text.trim() === '' ? rest : { ...rest, caFile: text.trim() };
}

/** The connection kind a choice's value names, or undefined. */
export function kindOf(value: string): ConnectionKind | undefined {
  const kinds: readonly ConnectionKind[] = ['sqlite-new', 'sqlite-file', 'postgres', 'sqlserver'];
  return kinds.find((kind) => kind === value);
}

/** The kinds of connection, in words. */
export const KIND_OPTIONS: readonly ConfigOption[] = [
  { value: 'sqlite-new', label: 'A new database', about: 'fnloom makes a SQLite file and keeps it with this instance. The easiest start: nothing to install.' },
  { value: 'sqlite-file', label: 'A SQLite file', about: 'A SQLite file already on the machine this runs on.' },
  { value: 'postgres', label: 'Postgres', about: 'A Postgres server, by its connection URL.' },
  { value: 'sqlserver', label: 'SQL Server', about: 'A Microsoft SQL Server, by its host, database and sign-in.' },
];

/** Whether queries may change rows, in words. */
export const DATA_OPTIONS: readonly ConfigOption[] = [
  { value: 'read-only', label: 'Only read', about: 'Queries read rows and never change them.' },
  { value: 'read-write', label: 'Read and change rows', about: 'Queries may also add, change and remove rows. Each change waits for the person to approve it.' },
];

/** Whether the chat may make and change tables, in words. */
export const SCHEMA_OPTIONS: readonly ConfigOption[] = [
  { value: 'none', label: 'Never', about: 'The tables stay as they are.' },
  { value: 'allowed', label: 'After approval', about: 'The chat may make tables and add columns, each change approved by the person first.' },
];

/** Who may use it, in words. */
export const AUDIENCE_OPTIONS: readonly ConfigOption[] = [
  { value: 'public', label: 'Everyone', about: 'Everyone on this hub can ask about it and use its saved queries.' },
  { value: 'shared', label: 'Chosen people', about: 'Only the people and groups named below (and admins).' },
  { value: 'private', label: 'Only admins', about: 'Only this hub’s admins.' },
];

/** What the connection test found, as the check row says it. */
export function connectionOutcome(found: ConnectionCheckValue): CheckOutcome {
  if (!found.ok) { return { ok: false, title: found.refused === true ? 'The database refused the sign-in' : 'It couldn’t connect', detail: found.problem, ...(found.refused === true ? { status: 'needs-sign-in' as const } : {}) }; }
  if (found.made === true) { return { ok: true, title: 'Ready: the file will be made on the first start', detail: found.where === undefined ? undefined : `At ${found.where}` }; }
  const tables = found.tables ?? 0;
  return { ok: true, title: `Connected: ${tables === 0 ? 'no tables yet' : `${String(tables)} ${tables === 1 ? 'table' : 'tables'}`}`, detail: found.where === undefined ? undefined : `At ${found.where}` };
}

/** What the connection still needs before it can be tested, in words, or `''`. */
export function untestable(connection: ConnectionValue): string {
  switch (connection.kind) {
    case 'sqlite-new': return connection.path.trim() === '' ? 'Name the file first.' : '';
    case 'sqlite-file': return connection.path.trim() === '' ? 'Type where the file is first.' : '';
    case 'postgres': return connection.url === '' ? 'Paste the connection URL first.' : '';
    case 'sqlserver': return connection.host.trim() === '' || connection.database.trim() === '' || connection.user.trim() === '' || connection.password === '' ? 'Fill in the host, database, user and password first.' : '';
  }
}


/**
 * The problems to fix before saving, by field path: a name; the connection's fields for its kind (a plain file name
 * for a new file, a full path for an existing one, a Postgres URL, SQL Server's host, database, user and password); and
 * at least one person when it is for chosen people.
 */
export function databaseProblems(config: DatabaseConfigValue): ConfigProblems {
  const out: Record<string, string[]> = {};
  const add = (path: string, line: string): void => { (out[path] ??= []).push(line); };
  if (config.label.trim() === '') { add('label', 'Give it a short name people read, such as “Shop orders”.'); }
  const connection = config.connection;
  switch (connection.kind) {
    case 'sqlite-new':
      if (connection.path.trim() === '') { add('connection.path', 'Name the file, such as shop.db.'); }
      else if (/[/\\:]/u.test(connection.path)) { add('connection.path', 'Only a file name, with no folder: it is kept in this instance’s data folder.'); }
      break;
    case 'sqlite-file':
      if (connection.path.trim() === '') { add('connection.path', 'Type the SQLite file’s full path.'); }
      else if (!isAbsolutePath(connection.path)) { add('connection.path', `“${connection.path.trim()}” isn’t a full path: start with / (or a drive letter such as C:\\ on Windows).`); }
      break;
    case 'postgres':
      if (connection.url === '') { add('connection.url', 'Paste the connection URL.'); }
      else if (connection.url !== SECRET_KEPT && !/^postgres(?:ql)?:\/\//u.test(connection.url.trim())) { add('connection.url', 'A Postgres URL starts with postgres:// (postgres://user:password@host:5432/database).'); }
      break;
    case 'sqlserver':
      if (connection.host.trim() === '') { add('connection.host', 'Type the server’s host name.'); }
      if (connection.database.trim() === '') { add('connection.database', 'Type the database’s name.'); }
      if (connection.user.trim() === '') { add('connection.user', 'Type the user name it signs in as.'); }
      if (connection.password === '') { add('connection.password', 'Type the password.'); }
      if (connection.port !== undefined && (connection.port < 1 || connection.port > 65_535)) { add('connection.port', 'A port is between 1 and 65535.'); }
      if (connection.caFile !== undefined && !isAbsolutePath(connection.caFile)) { add('connection.caFile', `“${connection.caFile.trim()}” isn’t a full path: start with / (or a drive letter such as C:\\ on Windows).`); }
      break;
  }
  if (config.audience.visibility === 'shared' && config.audience.with.length === 0) { add('audience.with', 'Name at least one person or group, or choose another option.'); }
  return out;
}
