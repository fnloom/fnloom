/**
 * The app's image actions over its stores, made once at the root (`App.vue`) and provided as `IMAGE_ACTIONS`; a chat's
 * thread provides its own `IMAGE_CHAT` from it (`chatFor`) and tells it which chat is open (`seen`).
 */
import type { InjectionKey } from 'vue';
import type { Router } from 'vue-router';
import type { Stores } from '../state/stores.ts';
import { ImageActionsController, SAVE_TO_FILES_FN } from './controller.ts';

/** The controller itself, for the chat's thread (its `IMAGE_CHAT`) and the dialogs it draws. */
export const IMAGE_CONTROLLER: InjectionKey<ImageActionsController> = Symbol('image-controller');

/** The image actions over the app's stores. */
export function createImageActions(stores: Pick<Stores, 'chat' | 'resources' | 'toasts'>, router: Pick<Router, 'push'>): ImageActionsController {
  const { chat, resources, toasts } = stores;
  return new ImageActionsController({
    resources: {
      pictureUrl: (uri, form) => resources.pictureUrl(uri, form),
      record: (uri) => resources.record(uri),
      importContent: (content, name) => resources.importContent(content, name),
      importUrl: (url) => resources.importUrl(url),
    },
    chat: {
      sessions: chat.sessions,
      composer: (id) => chat.composer(id),
      thread: (id) => chat.thread(id),
      renderers: chat.renderers,
    },
    upload: (blob, name) => chat.uploadFile(blob, name),
    push: (to) => router.push(to),
    // fs offers it to this person: they may run its save with `!`
    canSaveToFiles: () => chat.capabilities.value.value?.invocations.some((one) => one.fn === SAVE_TO_FILES_FN) === true,
    notify: (text, tone) => {
      if (tone === 'danger') { toasts.error(text); } else if (tone === 'warn') { toasts.push({ tone: 'warn', title: text }); } else { toasts.ok(text); }
    },
  });
}
