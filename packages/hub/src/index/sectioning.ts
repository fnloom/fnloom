/**
 * Choosing and running a sectioner for a resource. A user's section rule beats any system default; among rules,
 * and among defaults, the most specific match wins. Defaults are the serving system's own sectioners, then the
 * hub's (whose `hub/whole` matches everything). Matching sees the form a resource is read in (its primary form), so
 * a web page read as markdown gets `hub/headings` and a spreadsheet read as tables gets `hub/tables`. The hub's
 * sectioners run here over that form's text; a system's run on that system.
 */
import { Section, type FormKind, type QualifiedName, type ResourceStat, type ResourceUri, type SystemName } from '@fnloom/core';
import { z } from 'zod';
import type { HubTasks } from '../workers/hub-tasks.ts';
import type { Catalog } from '../catalog/index.ts';
import { allRows } from '../store/rows.ts';
import type { ResourceRouter } from '../link/index.ts';
import type { HubStore } from '../store/index.ts';
import { DEFAULT_SECTION_SHAPE, type SectionShape } from './section-shape.ts';
import { hubSectioners, matchScore, shapeSections, type SectionInput, type Sectioner } from './sectioners.ts';

/** The best-scoring candidate, or undefined when none fits. */
function best<T>(candidates: readonly T[], score: (candidate: T) => number | undefined): T | undefined {
  let found: { candidate: T; score: number } | undefined;
  for (const candidate of candidates) {
    const s = score(candidate);
    if (s !== undefined && (found === undefined || s > found.score)) { found = { candidate, score: s }; }
  }
  return found?.candidate;
}

/** Cutting big texts on the hub's workers (`hub/section`): texts of `minChars` and more go there. */
export interface SectionOffload {
  readonly tasks: () => Pick<HubTasks, 'run'> | undefined;
  readonly minChars: number;
}

/** What `hub/section` answers. */
const SectionOutput = z.object({ sections: z.array(Section) });

/** A value checked as JSON (a task's input). */
const JsonValue = z.json();

/** Picks sectioners and cuts resources with them. */
export class Sectioning {
  readonly #store: HubStore;
  readonly #catalog: Catalog;
  readonly #router: ResourceRouter;
  readonly #hub: ReadonlyMap<string, Sectioner>;
  readonly #shape: SectionShape;
  readonly #offload: SectionOffload | undefined;

  /**
   * `shape`: how sections are shaped (`FNLOOM_SECTION_MIN_CHARS`, `FNLOOM_SECTION_MAX_CHARS`), the hub's and systems'
   * alike. `offload`: big texts are cut by the hub's sectioners on a worker.
   */
  constructor(options: { store: HubStore; catalog: Catalog; router: ResourceRouter; hub?: readonly Sectioner[]; shape?: SectionShape; offload?: SectionOffload }) {
    // the hub's own sectioners only: a worker runs the same ones (`hub/section`)
    this.#offload = options.hub === undefined ? options.offload : undefined;
    this.#store = options.store;
    this.#catalog = options.catalog;
    this.#router = options.router;
    this.#shape = options.shape ?? DEFAULT_SECTION_SHAPE;
    this.#hub = new Map((options.hub ?? hubSectioners(this.#shape)).map((s) => [s.name, s]));
  }

  /** The sectioner for a resource served by `system`, read in `form` (its raw text when absent). */
  async choose(stat: ResourceStat, system: SystemName, form?: FormKind): Promise<QualifiedName> {
    const rule = best(await allRows(this.#store.table('sectionRules')), (r) => matchScore(r.match, stat, form));
    if (rule !== undefined) { return rule.sectioner; }
    // a sectioner an admin switched off is passed over for the hub's
    const off = new Set((await allRows(this.#store.table('itemSwitches'), { where: { system, section: 'sectioners' } })).map((row) => row.name));
    const own = best((await this.#catalog.entries('sectioners', { system })).filter((e) => !off.has(e.name)), (e) => matchScore(e.decl.match, stat, form));
    if (own !== undefined) { return own.name; }
    const hub = best([...this.#hub.values()], (s) => matchScore(s.match, stat, form));
    if (hub === undefined) { throw new Error('the hub has no sectioner that matches everything'); }
    return hub.name;
  }

  /**
   * Cut a resource's text with a sectioner: the hub's here (over the form given), a system's over its link, whose
   * sections too small to stand alone are merged into a neighbour as the hub's are (`shapeSections`).
   */
  async cut(sectioner: QualifiedName, uri: ResourceUri, input: SectionInput): Promise<Section[]> {
    const local = this.#hub.get(sectioner);
    if (local !== undefined) {
      const tasks = this.#offload === undefined || input.text.length < this.#offload.minChars ? undefined : this.#offload.tasks();
      if (tasks === undefined) return local.sections(input);
      const text = new TextEncoder().encode(input.text);
      const version = input.version === undefined ? [] : [new TextEncoder().encode(JSON.stringify(input.version))];
      const done = await tasks.run('hub/section', {
        sectioner, minChars: this.#shape.minChars, maxChars: this.#shape.maxChars, stat: JsonValue.parse(input.stat), ...(input.form === undefined ? {} : { form: input.form }),
      }, { bytes: [text, ...version], priority: 'background', label: input.stat.name });
      return SectionOutput.parse(done.output).sections;
    }
    return shapeSections(await this.#router.sections(sectioner, uri, input.stat.version), input.text, this.#shape);
  }
}
