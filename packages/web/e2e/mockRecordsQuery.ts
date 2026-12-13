/**
 * The mock hub's hub data query: `hub/records_get_query` answers with a saved query over tasks (whatever was asked),
 * a quiet read of that saved query gives its whole table (tasks as records, each naming a note),
 * `hub/records_fns_generate` lists the fns it made for a type, and `widgets/save_widget` keeps a widget.
 */
import { Json, type ReadTableArgs } from '@fnloom/core';
import { ASK_FN, SAMPLE_ASK_ANSWER, SAMPLE_ASK_TABLE, SAMPLE_FNS_MADE, SAMPLE_SAVED_WIDGET } from '../src/data/test/ask-samples.ts';

/** What a run of one of these fns returns in the mock; undefined for any other fn. */
export function recordsQueryRunOutput(fn: string, args: Json | undefined): Json | undefined {
  switch (fn) {
    case 'hub/records_get_query': return SAMPLE_ASK_ANSWER;
    case 'widgets/save_widget': return SAMPLE_SAVED_WIDGET;
    case 'hub/records_fns_generate': {
      const type = typeof args === 'object' && args !== null && !Array.isArray(args) && typeof args['type'] === 'string' ? args['type'].replace('/', '.') : 'tasks.Task';
      return typeof SAMPLE_FNS_MADE === 'object' && SAMPLE_FNS_MADE !== null && !Array.isArray(SAMPLE_FNS_MADE) ? { ...SAMPLE_FNS_MADE, type } : SAMPLE_FNS_MADE;
    }
    default: return undefined;
  }
}

/** A quiet read of the saved query; undefined for any other fn. */
export function recordsQueryRead(input: ReadTableArgs): Json | undefined {
  return input.fn === ASK_FN ? Json.parse(SAMPLE_ASK_TABLE) : undefined;
}
