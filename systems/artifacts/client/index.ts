/* eslint-disable vue/one-component-per-file -- the two result cards' wrappers, each one line */
/**
 * The artifacts system's client (documents, diagrams, sheets, decks and pages): the card every write shows in the chat (title, kind, version, the check, a live
 * preview, Open and downloads) and the Artifacts page (`/s/artifacts/library`: the list, and one artifact's source
 * editor beside its live preview, with versions and downloads), the card of the bulk evals and rewrites, "Put in a document" on every picture, the input for a picture in a form, and its config page (`ArtifactsConfig`). The chat loads
 * this module from the hub.
 */
import { client, type ResultViewOf } from '@fnloom/sdk';
import { defineComponent, h, markRaw, type Component } from 'vue';
import { artifacts, type ArtifactsContract } from '../shared/index.ts';
import ArtifactCard from './ArtifactCard.vue';
import ArtifactsConfig from './ArtifactsConfig.vue';
import EvalCard from './EvalCard.vue';
import LibraryPage from './LibraryPage.vue';
import PictureField from './PictureField.vue';
import { IMAGE_ACTIONS } from './image-actions.ts';
import { Report, Waiting, type ReportView, type WaitingView } from './importing.ts';

/** The writes whose runs show the card: each returns the artifact and its check. */
type CardFn = 'create' | 'edit' | 'rewrite' | 'revert' | 'import' | 'copy' | 'from_template' | 'template_set' | 'apply_look' | 'doc_replace_section' | 'doc_insert' | 'doc_move_section' | 'doc_style'
  | 'sheet_set' | 'sheet_clear' | 'sheet_fill' | 'sheet_rows' | 'sheet_cols' | 'sheet_format' | 'sheet_sheets' | 'sheet_name' | 'sheet_sort' | 'sheet_chart'
  | 'deck_replace_slide' | 'deck_insert_slide' | 'deck_move_slide' | 'deck_remove_slide' | 'deck_notes' | 'deck_style' | 'page_edit';

/** The bulk runs over an artifact's items: each returns the artifact and what came of the items. */
type EvalFn = 'sheet_eval' | 'doc_eval' | 'deck_eval' | 'doc_rewrite' | 'deck_rewrite';

/** Every prop a result renderer is drawn with, declared so none falls through as an attribute. */
const VIEW_PROPS = ['run', 'fn', 'args', 'result', 'title', 'system'] as const;

/** The source a write's args carried whole (create, rewrite), else undefined. */
function sourceOf(args: object): string | undefined {
  return 'source' in args && typeof args.source === 'string' ? args.source : undefined;
}

/** What an import says it kept and left out (runs from before it did say nothing). */
function reportOf(result: object): ReportView | undefined {
  return 'report' in result ? Report.safeParse(result.report).data : undefined;
}

/** Model work that waits for the person's OK. */
function waitingOf(result: object): WaitingView | undefined {
  return 'waiting' in result ? Waiting.safeParse(result.waiting).data : undefined;
}

/** The file an import read. */
function fileOf(args: object): string | undefined {
  return 'uri' in args && typeof args.uri === 'string' ? args.uri : undefined;
}

/** The card for one write fn: its result's artifact and check, and the source its args carried. */
function card<K extends CardFn>(): Component<ResultViewOf<ArtifactsContract, K>> {
  return markRaw(defineComponent((props: ResultViewOf<ArtifactsContract, K>) => () => h(ArtifactCard, {
    artifact: props.result.artifact, check: props.result.check, source: sourceOf(props.args), report: reportOf(props.result), waiting: waitingOf(props.result), file: fileOf(props.args), system: props.system,
    // eslint-disable-next-line vue/require-prop-types -- typed by the setup function's ResultViewOf, checked by vue-tsc
  }), { name: 'ArtifactResult', props: [...VIEW_PROPS] }));
}

/** The card for one bulk run: its answers or changes, and what is missing. */
function evalCard<K extends EvalFn>(): Component<ResultViewOf<ArtifactsContract, K>> {
  return markRaw(defineComponent((props: ResultViewOf<ArtifactsContract, K>) => () => h(EvalCard, { artifact: props.result.artifact, result: props.result,
    // eslint-disable-next-line vue/require-prop-types -- typed by the setup function's ResultViewOf, checked by vue-tsc
  }), { name: 'EvalResult', props: [...VIEW_PROPS] }));
}

export default client(artifacts, {
  results: {
    fns: {
      create: card<'create'>(), edit: card<'edit'>(), rewrite: card<'rewrite'>(), revert: card<'revert'>(), import: card<'import'>(),
      doc_replace_section: card<'doc_replace_section'>(), doc_insert: card<'doc_insert'>(), doc_move_section: card<'doc_move_section'>(), doc_style: card<'doc_style'>(), copy: card<'copy'>(),
      from_template: card<'from_template'>(), template_set: card<'template_set'>(), apply_look: card<'apply_look'>(),
      sheet_set: card<'sheet_set'>(), sheet_clear: card<'sheet_clear'>(), sheet_fill: card<'sheet_fill'>(), sheet_rows: card<'sheet_rows'>(), sheet_cols: card<'sheet_cols'>(),
      sheet_format: card<'sheet_format'>(), sheet_sheets: card<'sheet_sheets'>(), sheet_name: card<'sheet_name'>(), sheet_sort: card<'sheet_sort'>(), sheet_chart: card<'sheet_chart'>(),
      deck_replace_slide: card<'deck_replace_slide'>(), deck_insert_slide: card<'deck_insert_slide'>(), deck_move_slide: card<'deck_move_slide'>(),
      deck_remove_slide: card<'deck_remove_slide'>(), deck_notes: card<'deck_notes'>(), deck_style: card<'deck_style'>(), page_edit: card<'page_edit'>(),
      sheet_eval: evalCard<'sheet_eval'>(), doc_eval: evalCard<'doc_eval'>(), deck_eval: evalCard<'deck_eval'>(), doc_rewrite: evalCard<'doc_rewrite'>(), deck_rewrite: evalCard<'deck_rewrite'>(),
    },
  },
  inputs: { Picture: PictureField },
  imageActions: IMAGE_ACTIONS,
  pages: { LibraryPage },
  configs: { ArtifactsConfig },
});

/** Its config page, also by name (the hub's config pages load it from the build by the name the contract gives). */
export { ArtifactsConfig };
