/**
 * `@fnloom/core/push`: the few values the web app's service worker needs, in a module that imports nothing, so the
 * worker's build carries none of the contracts (zod, gin and the rest of `@fnloom/core`). The barrel re-exports them.
 * Types the worker reads (`Notification`, `NoticePush`) it imports as types only.
 */

/** The action id a notice's Reply button has (an agent's buttons may not use it). */
export const NOTIFY_REPLY_ACTION = 'reply';
