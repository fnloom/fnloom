import { InstanceName } from '@fnloom/core';
import { describe, expect, it } from 'vitest';
import { ADMIN, instanceRow } from '../catalog/fixtures.ts';
import { sourceInstanceChoices } from './source-instances.ts';

const LAPTOP = InstanceName.parse('laptop');
const DESK = InstanceName.parse('desk');
const OLD = InstanceName.parse('old');

describe('the instances a context source can sync from', () => {
  it('skips the removed and those an admin turned off, connected or not', () => {
    const rows = [
      instanceRow('fs', 'connected', { description: 'Main' }),
      instanceRow('fs', 'disconnected', { instance: LAPTOP, description: 'Laptop' }),
      instanceRow('fs', 'disconnected', { instance: DESK, description: 'Desk', off: { by: ADMIN, at: 1 } }),
      instanceRow('fs', 'removed', { instance: OLD }),
    ];
    expect(sourceInstanceChoices(rows, (instance) => instance === 'main')).toEqual([
      { name: 'main', description: 'Main', connected: true },
      { name: LAPTOP, description: 'Laptop', connected: false },
    ]);
  });
});
