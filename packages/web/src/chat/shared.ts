/**
 * The chat's own Vue and SDK (and the SDK's sync declarations), handed to systems' client builds (which keep both external) before the first one
 * loads. Imported lazily, so the app's first page doesn't carry the SDK.
 */
import * as sdk from '@fnloom/sdk';
import { shareModules } from '@fnloom/sdk/client';
import * as sync from '@fnloom/sdk/sync';
import * as vue from 'vue';

/** Share the chat's modules with system builds. */
export function shareChatModules(): void {
  shareModules({ vue, sdk, sync });
}
