/**
 * The artifacts system's config and what its config page's checks answer. Nothing is needed to start: every field left
 * out keeps the machine's setting (`ARTIFACTS_*`), and the page shows what that is.
 */
import { action, g, type Infer } from '@fnloom/sdk';

/** The artifacts system's config: each field overrides the machine's `ARTIFACTS_*` setting of the same meaning. */
export const ArtifactsConfig = g.obj({
  useBrowser: g.field(g.optional(g.bool()), { docs: 'Draw diagrams with the web system\'s browser when it is connected, for the best look (ARTIFACTS_USE_BROWSER, on unless changed). Off: only the built-in renderer, which draws fewer kinds of diagram.' }),
  browserTimeout: g.field(g.optional(g.duration()), { docs: 'How long the browser may take to draw one diagram or page, in milliseconds (ARTIFACTS_BROWSER_TIMEOUT: 20 s unless changed; 1 s to 60 s).' }),
  renderWidth: g.field(g.optional(g.num({ whole: true, min: 400, max: 1600 })), { docs: 'How wide a picture of an artifact is drawn when the request names no width, in pixels (ARTIFACTS_RENDER_WIDTH: 1024 unless changed).' }),
  readLines: g.field(g.optional(g.num({ whole: true, min: 10, max: 2000 })), { docs: 'How many lines of an artifact the chat reads at once when it names no limit (ARTIFACTS_READ_LINES: 400 unless changed).' }),
  maxSource: g.field(g.optional(g.num({ whole: true, min: 1000, max: 5_000_000 })), { docs: 'The largest an artifact may be, in characters (ARTIFACTS_MAX_SOURCE: a million unless changed).' }),
  checkProblems: g.field(g.optional(g.num({ whole: true, min: 1, max: 50 })), { docs: 'How many problems one check lists, errors first (ARTIFACTS_CHECK_PROBLEMS: 6 unless changed).' }),
  askOver: g.field(g.optional(g.num({ min: 0, max: 1000 })), { docs: 'Ask the person before a model reads scanned pages, tidies a document or works through a sheet, document or deck when it should cost more than this many dollars (ARTIFACTS_ASK_OVER: 0.25 unless changed); 0 asks every time.' }),
  evalModels: g.field(g.optional(g.obj({
    decisions: g.field(g.optional(g.text({ minLength: 1 })), { docs: 'Artifacts: decisions. The model that picks from given answers: a decision model, which is the fastest and cheapest. Empty: the hub\'s Decide model, else the text model below.' }),
    text: g.field(g.optional(g.text({ minLength: 1 })), { docs: 'Artifacts: text. The model that writes free text answers, and settles what the decision model is unsure of. Empty: the hub\'s Chat model.' }),
    vision: g.field(g.optional(g.text({ minLength: 1 })), { docs: 'Artifacts: vision. The model that looks at pictures of pages and slides. Empty: the hub\'s model for describing images.' }),
  })), { docs: 'The models that work through a sheet\'s rows, a document\'s sections or a deck\'s slides in bulk (sheet_eval, doc_eval, deck_eval). Only the artifacts system uses them.' }),
});
export type ArtifactsConfigValue = Infer<typeof ArtifactsConfig>;

/** One renderer tried on a sample. */
const RendererCheck = g.obj({ ok: g.bool(), ms: g.optional(g.num({ min: 0 })), problem: g.optional(g.text()) });

/** Each renderer tried: diagrams (Mermaid's checker), PDF (the typesetter) and pictures (PNG). */
export const RenderersCheck = g.obj({
  diagrams: RendererCheck, pdf: RendererCheck, pictures: RendererCheck,
  fonts: g.field(g.optional(g.text()), { docs: 'What to install when this server has no font for Chinese, Japanese or Korean.' }),
});
export type RenderersCheckValue = Infer<typeof RenderersCheck>;

/** The machine's settings: what each empty field keeps. */
export const ArtifactDefaults = g.obj({
  useBrowser: g.bool(), browserTimeout: g.num({ whole: true }), renderWidth: g.num({ whole: true }), readLines: g.num({ whole: true }), maxSource: g.num({ whole: true }), checkProblems: g.num({ whole: true }), askOver: g.num({ min: 0 }),
});
export type ArtifactDefaultsValue = Infer<typeof ArtifactDefaults>;

/** The models one eval role may be set to, and the one it uses while it is empty. */
const EvalRoleModels = g.obj({ models: g.list(g.obj({ id: g.text(), name: g.text() })), usual: g.optional(g.text()) });
/** The models for bulk work: each role's choices. */
export const EvalModelChoices = g.obj({ decisions: EvalRoleModels, text: EvalRoleModels, vision: EvalRoleModels });
export type EvalModelChoicesValue = Infer<typeof EvalModelChoices>;

/** The config page's actions, sent by an admin before or after a config is saved. */
export const CONFIG_ACTIONS = {
  artifact_defaults: action({ description: 'The machine\'s ARTIFACTS_* settings: what each empty config field keeps.', input: g.obj({}), returns: ArtifactDefaults }),
  eval_models: action({ description: 'The models each bulk work role (decisions, text, vision) may be set to, and the one it uses while it is empty.', input: g.obj({}), returns: EvalModelChoices }),
  check_renderers: action({ description: 'Try each renderer on a tiny sample (a diagram, a PDF page, a picture): whether it works here, and how long it took.', input: g.obj({}), returns: RenderersCheck }),
};
