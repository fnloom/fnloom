/**
 * The data system (build 8, `core/data.ts`): records of stored types, kept and searched by the hub. Every surface
 * (the hub link for systems, the hub fns `hub/records_*` for agents, the web's Data page) asks one `DataService` as
 * someone (`DataAsker`), and every read is a query with a page: filters and sorts go to the database, text and meaning
 * to the hub's index. The implementation is `StoreDataService` (`data/service.ts`).
 */
import type {
  ActorId, DataRecord, QualifiedName, DataSetPage, InputProblem, DataSetQuery, RecordGet, RecordPage, RecordQuery, RecordRemove, RecordSave, RecordTableQuery, RecordUpdate,
  RecordVersionsPage, RecordVersionsQuery, ResultTable, RunId, SystemName, UserInfo,
} from '@fnloom/core';
import type { AccessScope } from '../access/index.ts';
import type { DataQueryService } from './query/service.ts';

/** Who asks: a person (or a system's actor outside a run), what they may see, and the system and run writing for them. */
export interface DataAsker {
  readonly actor: ActorId;
  readonly access: AccessScope;
  /** The system that writes, when one does (its records say so). */
  readonly system?: SystemName | undefined;
  /** The run that writes, when one does. */
  readonly run?: RunId | undefined;
  /** The run's person as the run has them (name, role, groups): what a query source system is told it runs for. */
  readonly user?: UserInfo | undefined;
}

/** Stored types and their records. */
export interface DataService {
  /** The stored types the asker sees, with how many records they see of each. */
  sets(query: DataSetQuery, asker: DataAsker): Promise<DataSetPage>;
  /** A page of one type's records, filtered, sorted and searched. */
  find(query: RecordQuery, asker: DataAsker): Promise<RecordPage>;
  /** One record, or undefined when there is none the asker may see. */
  get(query: RecordGet, asker: DataAsker): Promise<DataRecord | undefined>;
  /**
   * The same records as a `ResultTable`, offset-paged (what widgets draw): the id column is the key, the scalar fields
   * are editable in place, and `records` names the type and the id column.
   */
  table(query: RecordTableQuery, asker: DataAsker): Promise<ResultTable>;
  /** Add or replace a record; refused when the value doesn't fit the type, or the record moved past `expect`. */
  save(input: RecordSave, asker: DataAsker): Promise<DataRecord>;
  /** Widget pass: change some fields of one record in place (the Data grid's inline edit); checked like a save. */
  update(input: RecordUpdate, asker: DataAsker): Promise<DataRecord>;
  /**
   * What a save or an update would be refused for, with the arg path of each problem (`value.stars`, `set.due`),
   * without saving anything: the hub fns check this before anyone is asked to approve the write. A record that isn't
   * there (or the asker can't see) is left to the save, which says so.
   */
  problems(input: RecordSave | RecordUpdate, asker: DataAsker): Promise<InputProblem[]>;
  /** Remove a record; its versions stay. */
  remove(input: RecordRemove, asker: DataAsker): Promise<boolean>;
  /** A record's history, newest first. */
  versions(query: RecordVersionsQuery, asker: DataAsker): Promise<RecordVersionsPage>;
  /**
   * A stored type's untrusted fields (`RecordStorage.untrusted`): written by someone other than the person, fenced
   * wherever a record is put in front of a model. None for a type that names none (or isn't stored).
   */
  untrusted(type: QualifiedName): Promise<readonly string[]>;
  /** The hub data query over these records (`hub/records_*`, `query/service.ts`); absent where none is built (a test double). */
  readonly query?: DataQueryService | undefined;
}
