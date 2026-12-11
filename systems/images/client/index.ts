/**
 * The images system's client: the card every write shows in the chat (the picture or pictures with the app's image
 * actions, a before and after for edits, the version, model and cost), the Images page (`/s/images/library`: the
 * gallery, and one image with its markup, history and edit panel), and the image actions every picture in the app
 * offers through this system, and its config page (`ImagesConfig`). The chat loads this module from the hub.
 */
import { client, type FnViewOf, type ResultViewOf } from '@fnloom/sdk';
import { defineComponent, h, markRaw, type Component } from 'vue';
import { images, type HowValue, type ImagesContract, type ImageViewValue, type LayerValue, type WaitingValue } from '../shared/index.ts';
import { IMAGE_ACTIONS } from './actions.ts';
import DraftPicture from './DraftPicture.vue';
import ImageCard from './ImageCard.vue';
import ImagesConfig from './ImagesConfig.vue';
import LibraryPage from './LibraryPage.vue';

/** Every prop a result renderer is drawn with, declared so none falls through as an attribute. */
const VIEW_PROPS = ['run', 'fn', 'args', 'result', 'title', 'system'] as const;
/** Every prop a fn renderer is drawn with. */
const RUN_PROPS = ['run', 'status', 'args', 'result', 'error', 'progress', 'state', 'submit', 'system'] as const;

/** The writes whose runs show the card. */
type CardFn = 'generate' | 'variations' | 'edit' | 'remove_background' | 'transform' | 'flatten' | 'revert' | 'save' | 'copy' | 'mark';

/** Any images write's result, as far as the card reads it. */
interface AnyResult {
  readonly images?: readonly ImageViewValue[] | undefined;
  readonly image?: ImageViewValue | undefined;
  readonly others?: readonly ImageViewValue[] | undefined;
  readonly before?: { uri: string; version: number } | undefined;
  readonly model?: string | undefined;
  readonly cost?: number | undefined;
  readonly how?: HowValue | undefined;
  readonly waiting?: WaitingValue | undefined;
  readonly note?: string | undefined;
  readonly markup?: LayerValue | undefined;
}

/** What any write's result gives the card. */
export function cardOf(result: AnyResult) {
  const shown = result.images ?? (result.image === undefined ? [] : [result.image, ...(result.others ?? [])]);
  return { images: shown, before: result.before, model: result.model, cost: result.cost, how: result.how, waiting: result.waiting, note: result.note, markup: result.markup };
}

/** The card for one write fn. */
function card<K extends CardFn>(): Component<ResultViewOf<ImagesContract, K>> {
  return markRaw(defineComponent((props: ResultViewOf<ImagesContract, K>) => () => h(ImageCard, { ...cardOf(props.result), run: props.run }),
    // eslint-disable-next-line vue/require-prop-types -- typed by the setup function's ResultViewOf, checked by vue-tsc
    { name: 'ImageResult', props: [...VIEW_PROPS] }));
}

/** The model fns, whose runs show the picture forming while the model works. */
type ModelFn = 'generate' | 'variations' | 'edit' | 'remove_background';

/**
 * The whole run of a model fn: while it works, the latest draft it reported as its progress (kept as a hub resource);
 * once done, the same card as its result; nothing of its own when it failed or stopped (the run card says why).
 */
function forming<K extends ModelFn>(): Component<FnViewOf<ImagesContract, K>> {
  return markRaw(defineComponent((props: FnViewOf<ImagesContract, K>) => () => {
    if (props.result !== undefined) { return h(ImageCard, { ...cardOf(props.result), run: props.run }); }
    if (props.error !== undefined) { return null; }
    return h(DraftPicture, { message: props.progress?.message, run: props.run });
    // eslint-disable-next-line vue/require-prop-types -- typed by the setup function's FnViewOf, checked by vue-tsc
  }, { name: 'ImageRun', props: [...RUN_PROPS] }));
}

export default client(images, {
  fns: { generate: forming<'generate'>(), variations: forming<'variations'>(), edit: forming<'edit'>(), remove_background: forming<'remove_background'>() },
  results: {
    fns: {
      generate: card<'generate'>(), variations: card<'variations'>(), edit: card<'edit'>(), remove_background: card<'remove_background'>(),
      transform: card<'transform'>(), flatten: card<'flatten'>(), revert: card<'revert'>(), save: card<'save'>(), copy: card<'copy'>(), mark: card<'mark'>(),
    },
  },
  imageActions: IMAGE_ACTIONS,
  pages: { LibraryPage },
  configs: { ImagesConfig },
});

/** Its config page, also by name. */
export { ImagesConfig };
