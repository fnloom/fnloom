/**
 * The config page's checks (the contract's `configComponent.actions`): the machine's program limits, which an empty
 * field keeps, and a test run of a small sample program (the price-with-tax example) within the limits the page
 * holds, to show the program runtime works here and how long a run takes. Neither reads the saved config.
 */
import { checkProgram, ProgramError, runProgram, storedProgramScope, type ProgramLimitsValue } from '@fnloom/sdk/program';
import type { ProgramTrialValue } from '../shared/index.ts';
import { CODE_EXAMPLES } from './authoring.ts';

/** The sample a test run gives the example. */
const SAMPLE = { amount: 100, rate: 8.25 };

/** Check and run the sample within `limits`; what happened, in words, never throwing. */
export async function tryProgram(limits: ProgramLimitsValue, now: () => number = () => performance.now()): Promise<ProgramTrialValue> {
  const example = CODE_EXAMPLES.priceWithTax;
  try {
    const lookups = { types: () => Promise.resolve({ types: [] }), fn: () => Promise.resolve(undefined) };
    const program = await storedProgramScope({ types: [example.signature.args, example.signature.returns], programs: [example.program] }, lookups);
    const check = checkProgram(program, example.program, { args: example.signature.args, returns: example.signature.returns });
    if (check.expr === undefined || check.problems.length > 0) { return { ok: false, problem: `The sample program didn’t check: ${check.problems.join(' ')}` }; }
    const started = now();
    const result = await runProgram({
      program, expr: check.expr, args: example.signature.args, returns: example.signature.returns, calls: [], limits,
      call: () => Promise.reject(new Error('the sample calls no fn')),
    }, SAMPLE);
    return { ok: true, ms: Math.max(0, Math.round((now() - started) * 10) / 10), result: JSON.stringify(result) };
  } catch (error) {
    return { ok: false, problem: error instanceof ProgramError || error instanceof Error ? error.message : String(error) };
  }
}
