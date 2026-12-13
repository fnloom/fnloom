/** Where a caller hears what its model calls were (`scope.ts`): each finished call kept in order, the last one at hand. */
import { ModelCallId } from '@fnloom/core';
import { describe, expect, it } from 'vitest';
import { CallReceipts } from './scope.ts';

describe('call receipts', () => {
  it('keeps the finished calls oldest first, with the last at hand', () => {
    const receipts = new CallReceipts();
    expect(receipts.calls).toEqual([]);
    expect(receipts.last).toBeUndefined();
    const first = { modelCall: ModelCallId.parse('mdl_1'), model: 'small', cost: 0.001 };
    const second = { modelCall: ModelCallId.parse('mdl_2'), model: 'large', cost: 0.02, provider: 'openai' };
    receipts.record(first);
    receipts.record(second);
    expect(receipts.calls).toEqual([first, second]);
    expect(receipts.last).toEqual(second);
  });
});
