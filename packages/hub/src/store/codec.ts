/**
 * Rows to cells and back. A row is parsed with its table's schema before it is written and after it is read, so
 * nothing the schema refuses is ever stored or returned.
 *
 * Reading the same row again is cheaper: when a row's cells parsed to exactly the fields they hold (the schema added,
 * dropped and changed nothing: no defaults filled, no old fields, no transforms), its cells are remembered (`Checked`).
 * A later read of identical cells (every cell equal, compared as stored) is that same valid row, so its fields are
 * returned as decoded without parsing them again. A row from an older version, or any the schema reshapes, is never
 * remembered and is parsed on every read, as before.
 */
import { z } from 'zod';
import type { Cell, StoredRow } from './db.ts';
import { StoreError, type StoreErrorCode } from './errors.ts';
import type { Derived } from './derived.ts';
import { type ColumnKind, KEY_COLUMN, type Layout } from './schema.ts';

/** A parsed row seen as a plain record, to walk its fields. */
const FieldRecord = z.record(z.string(), z.unknown());

/** How many rows' cells one table remembers as checked, at most. */
const CHECKED_ROWS = 4_000;
/** How many characters of text cells one table remembers, at most. */
const CHECKED_CHARS = 4_000_000;

/** The cells of one table's rows that parsed to exactly their fields, by key, least recently read first. */
class Checked {
  readonly #rows = new Map<string, { cells: StoredRow; chars: number }>();
  #chars = 0;

  /** Whether these cells are the ones remembered for their key. */
  has(key: string, cells: StoredRow, layout: Layout): boolean {
    const known = this.#rows.get(key);
    if (known === undefined) return false;
    for (const column of layout.keys()) {
      if (known.cells[column] !== cells[column]) return false;
    }
    // read again: the most recent now
    this.#rows.delete(key);
    this.#rows.set(key, known);
    return true;
  }

  remember(key: string, cells: StoredRow): void {
    const old = this.#rows.get(key);
    if (old !== undefined) { this.#rows.delete(key); this.#chars -= old.chars; }
    let chars = key.length;
    for (const cell of Object.values(cells)) if (typeof cell === 'string') chars += cell.length;
    if (chars > CHECKED_CHARS / 8) return;
    this.#rows.set(key, { cells, chars });
    this.#chars += chars;
    for (const [oldest, entry] of this.#rows) {
      if (this.#rows.size <= CHECKED_ROWS && this.#chars <= CHECKED_CHARS) break;
      this.#rows.delete(oldest);
      this.#chars -= entry.chars;
    }
  }
}

/** Each table's checked rows, by its definition (a table's codecs are made afresh, its definition is one object). */
const checkedRows = new WeakMap<object, Checked>();

/**
 * Whether a parsed value is exactly the decoded one: the same JSON values all the way down, the same keys (a key
 * present but `undefined` on one side only differs), nothing but plain objects, arrays and JSON scalars.
 */
function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return typeof a !== 'object' || a === null || isPlainJson(a);
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!sameValue(a[i], b[i])) return false;
    return true;
  }
  if (Array.isArray(b) || !isRecord(a) || !isRecord(b)) return false;
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  for (const key of keys) {
    if (!Object.hasOwn(b, key) || !sameValue(a[key], b[key])) return false;
  }
  return true;
}

/** A row as a plain record of its fields: as it is when it is one (a parsed row always is), else checked by zod. */
function fieldsOf(row: unknown): Record<string, unknown> {
  return typeof row === 'object' && row !== null && !Array.isArray(row) && isRecord(row) ? row : FieldRecord.parse(row);
}

/** A plain object (not a class instance: a Date, a Map). */
function isRecord(value: object): value is Record<string, unknown> {
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** An object that is plain JSON all the way down (one side shared by identity: still only plain values count). */
function isPlainJson(value: object): boolean {
  if (Array.isArray(value)) {
    const items: unknown[] = value;
    return items.every((item) => typeof item !== 'object' || item === null || isPlainJson(item));
  }
  if (!isRecord(value)) return false;
  return Object.values(value).every((item) => typeof item !== 'object' || item === null || isPlainJson(item));
}

/** The fields of a remembered row, as the row they were checked to be (`Checked`). */
function checkedRow<Row>(_fields: Record<string, unknown>): _fields is Record<string, unknown> & Row {
  return true;
}

/** Encode one field value for its column. `undefined` (an absent field) is SQL `NULL`. */
export function encodeCell(kind: ColumnKind, value: unknown, where: string, code: StoreErrorCode = 'invalid-row'): Cell {
  if (value === undefined) return null;
  switch (kind) {
    case 'json':
      return JSON.stringify(value);
    case 'bool':
      if (typeof value === 'boolean') return value ? 1 : 0;
      break;
    case 'integer':
    case 'real':
      if (typeof value === 'number') return value;
      break;
    case 'text':
      if (typeof value === 'string') return value;
      break;
  }
  throw new StoreError(code, `${where}: a ${kind} column can't hold ${JSON.stringify(value)}`);
}

/** Decode one cell back into a field value. `NULL` is an absent field. */
export function decodeCell(kind: ColumnKind, cell: Cell | undefined): unknown {
  if (cell === null || cell === undefined) return undefined;
  switch (kind) {
    case 'json':
      return typeof cell === 'string' ? JSON.parse(cell) : undefined;
    case 'bool':
      return Number(cell) !== 0;
    case 'integer':
    case 'real':
      return typeof cell === 'bigint' ? Number(cell) : cell;
    case 'text':
      return typeof cell === 'string' ? cell : String(cell);
  }
}

/**
 * What the codec needs of a table definition (core's `TableDef`), typed by the row it produces rather than by its
 * schema's class, so a table picked by a generic name keeps its row type.
 */
export interface RowDef<Row, Key> {
  readonly row: { safeParse(input: unknown): z.ZodSafeParseResult<Row> };
  /** The stored key of a row. */
  readonly rowKey: (row: Row) => string;
  /** The stored key from a reader's key (core's `KeyOf`). */
  readonly key: (key: Key) => string;
}

/** Encodes and decodes the rows of one table. */
export class RowCodec<Row, Key> {
  readonly table: string;
  readonly def: RowDef<Row, Key>;
  readonly layout: Layout;
  /** Columns worked out from the rest of the row on every write and dropped on every read (`derived.ts`). */
  readonly derived: Derived<Row> | undefined;

  constructor(table: string, def: RowDef<Row, Key>, layout: Layout, derived?: Derived<Row>) {
    this.table = table;
    this.def = def;
    this.layout = layout;
    this.derived = derived;
  }

  /** Parse a row with the table's schema, refusing it with `invalid-row`. */
  parse(row: unknown): Row {
    const parsed = this.def.row.safeParse(row);
    if (!parsed.success) throw new StoreError('invalid-row', `table ${this.table}: ${z.prettifyError(parsed.error)}`, { cause: parsed.error });
    return parsed.data;
  }

  /** The key of a row. */
  keyOf(row: Row): string {
    return this.def.rowKey(row);
  }

  /** The stored key from a reader's key. */
  storedKey(key: Key): string {
    return this.def.key(key);
  }

  /**
   * Parse a row and turn it into cells: its key and every column (`NULL` for absent fields), derived columns worked out
   * afresh. The row returned is the one given, parsed (without the derived fields, as a read would give it).
   */
  encode(row: unknown): { row: Row; key: string; cells: StoredRow } {
    const parsed = this.parse(row);
    const fields = fieldsOf(this.derived === undefined ? parsed : this.derived.fill(parsed));
    const key = this.keyOf(parsed);
    const cells: StoredRow = { [KEY_COLUMN]: key };
    for (const [column, kind] of this.layout) cells[column] = encodeCell(kind, fields[column], `${this.table}.${column}`);
    return { row: this.derived === undefined ? parsed : this.#withoutDerived(parsed), key, cells };
  }

  /** A row without its derived fields. */
  #withoutDerived(row: Row): Row {
    const derived = this.derived;
    if (derived === undefined) return row;
    const fields = fieldsOf(row);
    // rows read back never carry them, so this is nearly always the row as it is
    if (![...derived.columns].some((column) => fields[column] !== undefined)) return row;
    return this.parse(Object.fromEntries(Object.entries(fields).filter(([field]) => !derived.columns.has(field))));
  }

  /**
   * Turn stored cells back into a row, parsed with the table's schema. Derived columns are left out. A field in
   * `unread` (its column wasn't read) takes the value given there.
   */
  decode(cells: StoredRow, unread?: Readonly<Record<string, unknown>>): Row {
    const fields: Record<string, unknown> = {};
    for (const [column, kind] of this.layout) {
      if (this.derived?.columns.has(column) === true) continue;
      const value = unread !== undefined && Object.hasOwn(unread, column) ? unread[column] : decodeCell(kind, cells[column]);
      if (value !== undefined) fields[column] = value;
    }
    // a whole row read before, cell for cell, that parsed to exactly its fields: the same valid row (`Checked`)
    const key = unread === undefined ? cells[KEY_COLUMN] : undefined;
    if (typeof key !== 'string') return this.parse(fields);
    let checked = checkedRows.get(this.def);
    if (checked === undefined) { checked = new Checked(); checkedRows.set(this.def, checked); }
    if (checked.has(key, cells, this.layout) && checkedRow<Row>(fields)) return fields;
    const row = this.parse(fields);
    if (sameValue(row, fields)) checked.remember(key, cells);
    return row;
  }
}
