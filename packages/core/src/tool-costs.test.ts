import { describe, expect, it } from 'vitest';
import { callParts, estimateTokens, splitCallCost, type CostPart, type LlmRequest, type LlmResponse } from './index.ts';

const sum = (values: readonly number[]): number => values.reduce((a, b) => a + b, 0);

describe('a model call’s cost split by part', () => {
  it('gives each of three tool calls its share of the output, as the estimates say, adding up to the actual cost exactly', () => {
    // the plan's example: $0.040, reasoning about 600 tokens, three tool calls about 100, 300 and 100
    const parts: CostPart[] = [
      { part: 'reasoning', side: 'output', estimate: 600 },
      { part: 'args', fn: 'fs/read', toolCall: 'a', side: 'output', estimate: 100 },
      { part: 'args', fn: 'fs/grep', toolCall: 'b', side: 'output', estimate: 300 },
      { part: 'args', fn: 'fs/read', toolCall: 'c', side: 'output', estimate: 100 },
    ];
    const split = splitCallCost({ parts, usage: { input: 0, output: 1_100 }, cost: 0.04, prices: { input: 3, output: 15 } });
    expect(split.method).toBe('scaled');
    expect(sum(split.parts.map((p) => p.cost))).toBe(0.04);
    expect(split.parts[2]?.cost).toBeCloseTo(0.04 * 300 / 1_100, 12);
    expect(split.parts.map((p) => p.outputTokens)).toEqual([600, 100, 300, 100]);
  });

  it('scales the estimates to the actual tokens, input and output apart, cached input from the start of the prompt at its price', () => {
    const parts: CostPart[] = [
      { part: 'system', side: 'input', estimate: 1_000 },
      { part: 'definition', fn: 'fs/read', side: 'input', estimate: 500 },
      { part: 'result', fn: 'fs/read', toolCall: 'a', side: 'input', estimate: 8_000 },
      { part: 'history', side: 'input', estimate: 500 },
      { part: 'text', side: 'output', estimate: 100 },
    ];
    // the prompt was 12,000 tokens (2,000 read from the cache), the answer 150
    const usage = { input: 10_000, cached: 2_000, output: 150 };
    const cost = 10_000 * 3e-6 + 2_000 * 0.3e-6 + 150 * 15e-6;
    const split = splitCallCost({ parts, usage, cost, prices: { input: 3, output: 15, cached: 0.3 } });
    const [system, definition, result, history, text] = split.parts;
    expect(sum(split.parts.map((p) => p.inputTokens + p.cachedTokens))).toBe(12_000);
    expect(system?.cachedTokens).toBe(1_200);
    expect(definition?.cachedTokens).toBe(600);
    expect(result?.cachedTokens).toBe(200);
    expect(result?.inputTokens).toBe(9_400);
    expect(history?.cachedTokens).toBe(0);
    expect(text?.outputTokens).toBe(150);
    expect(result?.scale).toBeCloseTo(1.2, 12);
    expect(text?.scale).toBeCloseTo(1.5, 12);
    expect(sum(split.parts.map((p) => p.cost))).toBeCloseTo(cost, 15);
    // the big result costs the most of the call
    expect(result?.cost).toBeGreaterThan(sum([system?.cost ?? 0, definition?.cost ?? 0, history?.cost ?? 0, text?.cost ?? 0]));
  });

  it('falls back to the plain estimate at the model’s prices when the provider reports no usage, marked estimated', () => {
    const split = splitCallCost({ parts: [{ part: 'result', fn: 'fs/read', side: 'input', estimate: 1_000 }, { part: 'text', side: 'output', estimate: 100 }], cost: 0, prices: { input: 1, output: 2 } });
    expect(split.method).toBe('estimated');
    expect(split.parts[0]?.cost).toBeCloseTo(0.001, 12);
    expect(split.parts[1]?.cost).toBeCloseTo(0.0002, 12);
  });

  it('reads a request and its answer into parts: the system prompt, each definition, each result by its fn call, the rest, and the answer', () => {
    const request: LlmRequest = {
      messages: [
        { role: 'system', content: 'You help.' },
        { role: 'user', content: 'Read a.md' },
        { role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'fs__read', arguments: '{"path":"a.md"}' }] },
        { role: 'tool', toolCallId: 'c1', content: 'x'.repeat(4_000) },
      ],
      tools: [{ name: 'fs__read', description: 'Read a file.', parameters: { type: 'object' } }],
    };
    const response: LlmResponse = { content: 'It says x.', reasoning: 'Look at it.', finishReason: 'tool_calls', toolCalls: [{ id: 'c2', name: 'fs__grep', arguments: '{"pattern":"x"}' }] };
    const parts = callParts(request, response);
    expect(parts.map((p) => [p.part, p.fn, p.toolCall])).toEqual([
      ['system', undefined, undefined], ['definition', 'fs/read', undefined], ['result', 'fs/read', 'c1'], ['history', undefined, undefined],
      ['reasoning', undefined, undefined], ['text', undefined, undefined], ['args', 'fs/grep', 'c2'],
    ]);
    expect(parts[2]?.estimate).toBe(estimateTokens('x'.repeat(4_000)));
  });
});
