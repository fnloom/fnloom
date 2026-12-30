/**
 * The chat's own Vue and SDK, and the rest of what systems' client builds keep external (`SHARED_IMPORTS` in
 * `@fnloom/sdk/build`: the SDK's sync declarations, its client runtime and page kit, `@fnloom/core`, zod and gin),
 * handed to them before the first one loads, so a build carries only its own code. Imported lazily, so the app's
 * first page doesn't carry the SDK.
 */
import * as gin from '@aeye/gin';
import * as core from '@fnloom/core';
import * as sdk from '@fnloom/sdk';
import * as client from '@fnloom/sdk/client';
import * as clientUi from '@fnloom/sdk/client-ui';
import * as clientUiState from '@fnloom/sdk/client-ui/state';
import * as sync from '@fnloom/sdk/sync';
import * as vue from 'vue';
import * as zod from 'zod';

/** Share the chat's modules with system builds. */
export function shareChatModules(): void {
  client.shareModules({ vue, sdk, sync, client, clientUi, clientUiState, core, zod, gin });
}
