import { describe, expect, it } from 'vitest';
import { platformAnswer } from './platform.ts';

describe('the platform adapter', () => {
  it('answers launcher commands with what the platform must do', () => {
    const self = { version: '1.0.0', boot: 'b1' };
    expect(platformAnswer('instance.start', { version: '1.1.0', mode: 'standby' }, self)).toEqual({ status: 'platform', request: { image: { tag: '1.1.0' }, strategy: 'RollingUpdate' } });
    expect(platformAnswer('instance.start', { version: '1.1.0' }, self)).toMatchObject({ request: { strategy: 'Recreate' } });
    expect(platformAnswer('launcher.instances', {}, self)).toEqual([{ id: 'b1', version: '1.0.0', role: 'active' }]);
    expect(platformAnswer('frontdoor.switch', {}, self)).toMatchObject({ status: 'platform' });
  });
});
