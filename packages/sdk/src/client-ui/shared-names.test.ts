/** A system bundle reads `@fnloom/sdk/client-ui` from the chat by name: the names the build lists are the module's own. */
import { describe, expect, it } from 'vitest';
import { exportNames } from '../build.ts';
import * as clientUi from './index.ts';
import * as state from './state.ts';

describe('the shared client-ui names', () => {
  it('lists every export of client-ui and of its state half, and nothing else', async () => {
    const own = (module: object): string[] => Object.keys(module).filter((name) => name !== 'default').sort();
    expect([...await exportNames('@fnloom/sdk/client-ui')].sort()).toEqual(own(clientUi));
    expect([...await exportNames('@fnloom/sdk/client-ui/state')].sort()).toEqual(own(state));
  });
});
