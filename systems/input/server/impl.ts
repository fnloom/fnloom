/**
 * The input system's implementation. `get_input` runs the form authoring agent (`authoring.ts`) on the run's
 * `ctx.ai()` and keeps a new form as the person's own `input/form` fn; here too are `check_form`, the `ask_*` fns that make quick forms, `save_form`, which keeps a form in the hub as
 * an `input/form` fn of its person (`hub/fns_save`), and the `form` kind that runs those fns. Nothing is stored here:
 * saved forms, their embeddings and who may use them are the hub's. Every input fn returns the form, which the chat
 * draws; nothing here waits for the answers.
 */
import { QualifiedName, type ActorId, type Json, type RunInfo, type ShareRule } from '@fnloom/core';
import { CallFailed, SAVE_FN_TAKEN, encodeValue, g, parseValue, sampleOf, wireType, type FnCtx, type FnTypes, type SystemImpl, type TypesOf } from '@fnloom/sdk';
import { AuthoringError } from '@fnloom/sdk/server';
import { Asked, FORM_KIND, WAIT_FOR_ANSWERS, input, nextAfterAsking, type AskedValue, type InputContract, type InputFormValue } from '../shared/index.ts';
import { fieldsOf, formProblems, quickForms } from '../shared/forms.ts';
import { FormAuthoring, checkForm, formAuthoring } from './authoring.ts';
import type { InputSettings } from './env.ts';

/** Everything the implementation is built from. */
export interface InputDeps {
  readonly settings: InputSettings;
}

/** A fn name from a form's name: `Project details!` becomes `project_details`. */
export function slugOf(name: string): string {
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 48);
  return slug === '' || /^[0-9]/.test(slug) ? `form_${slug}` : slug;
}

/**
 * The name to try a saved form under on its `attempt`th try (0 first): `base`, else `base_2`, `base_3`, …, never one
 * of the contract's own fns.
 */
export function nameFor(base: string, attempt: number): string {
  const own = new Set(Object.keys(input.defs.fns));
  const first = own.has(base) ? `${base}_form` : base;
  return attempt === 0 ? first : `${first}_${attempt + 1}`;
}

/** An input fn's answer: the form, the saved form it came from, and what the caller does next (by whether anyone watches). */
const asked = (ctx: { run: RunInfo }, form: InputFormValue, saved?: string): AskedValue => ({ form, next: nextAfterAsking(ctx.run), ...(saved === undefined ? {} : { saved: QualifiedName.parse(saved) }) });

/** How a form came to be shown (`form.shown`'s `how`). */
type ShownHow = 'get_input' | 'ask_text' | 'ask_choice' | 'ask_confirm' | 'ask_number' | 'ask_date' | 'form';

/** Show a form: tell the hub (`form.shown`), and give the input fn's answer. */
async function shown(ctx: { run: RunInfo } & Pick<FnCtx<FnTypes>, 'emit'>, form: InputFormValue, how: ShownHow, saved?: string): Promise<AskedValue> {
  await ctx.emit(input.events['form.shown'], {
    title: form.title, fields: fieldsOf(form.type).length, how, run: ctx.run.id, person: ctx.run.user.id,
    ...(saved === undefined ? {} : { form: saved }), ...(ctx.run.session === undefined ? {} : { chat: ctx.run.session }),
  });
  return asked(ctx, form, saved);
}

/** `hub/fns_save` as a run of `save_form` or `get_input` calls it. */
type SaveFn = FnCtx<TypesOf<InputContract['defs']['fns']['save_form']>>['fns']['saveFn'];

/** What keeping a form needs: its name, what it asks, the form, what it was made for and who may use it. */
interface KeepForm {
  readonly name: string;
  readonly description: string;
  readonly form: InputFormValue;
  readonly askedFor?: string | undefined;
  readonly share: ShareRule;
}

/** The form as its kind's payload reads it, or undefined when it isn't one. */
function readForm(payload: Json | undefined): InputFormValue | undefined {
  try {
    return parseValue(input.kinds.form.payload, payload ?? null);
  } catch {
    return undefined;
  }
}

/** Whether a hub fn failed because the name is taken. */
function taken(error: unknown): boolean {
  return error instanceof CallFailed && error.error.class !== 'cancelled' && error.error.code === SAVE_FN_TAKEN;
}

/**
 * Keep a form in the hub as an `input/form` fn of the run's person, under its name's slug or the next free one
 * (`project_details`, `project_details_2`, …); undefined when every name tried is taken. The hub embeds it for search,
 * its first example the description it was made for.
 */
async function keepForm(saveFn: SaveFn, keep: KeepForm, tries: number): Promise<{ fn: string; version: number } | undefined> {
  const base = slugOf(keep.name);
  for (let attempt = 0; attempt < tries; attempt += 1) {
    try {
      const saved = await saveFn({
        kind: FORM_KIND,
        name: nameFor(base, attempt),
        description: keep.description.trim(),
        instructions: `Shows the "${keep.form.title}" form to the person. ${WAIT_FOR_ANSWERS}`,
        payload: encodeValue(input.kinds.form.payload, keep.form),
        examples: [{ args: {}, ...(keep.askedFor === undefined ? {} : { note: `Made for: ${keep.askedFor}` }) }],
        tags: ['input'],
        share: keep.share,
      });
      return { fn: saved.fn, version: saved.version };
    } catch (error) {
      if (!taken(error)) { throw error; }
    }
  }
  return undefined;
}

/** Build the input implementation. */
export function createInputImpl(deps: InputDeps): SystemImpl<InputContract['defs']> {
  const s = deps.settings;
  return {
    fns: {
      check_form: {
        run(args, ctx) {
          const problems = checkForm(args.form, ctx.config.maxFields ?? s.INPUT_MAX_FIELDS);
          return Promise.resolve(ctx.done({ ok: problems.length === 0, problems, fields: fieldsOf(args.form.type).length }));
        },
      },
      ask_text: { run: async (args, ctx) => ctx.done(await shown(ctx, quickForms.text(args), 'ask_text')) },
      ask_choice: {
        run: (args, ctx) => {
          const options = new Set(args.options.map((option) => option.trim()).filter((option) => option !== ''));
          return options.size < 2 ? Promise.resolve(ctx.invalid([{ path: 'options', message: 'Give at least two different options.' }])) : shown(ctx, quickForms.choice(args), 'ask_choice').then((value) => ctx.done(value));
        },
      },
      ask_confirm: { run: async (args, ctx) => ctx.done(await shown(ctx, quickForms.confirm(args), 'ask_confirm')) },
      ask_number: {
        run: async (args, ctx) => (args.min !== undefined && args.max !== undefined && args.min > args.max
          ? ctx.invalid([{ path: 'max', message: 'max is below min.' }])
          : ctx.done(await shown(ctx, quickForms.number(args), 'ask_number'))),
      },
      ask_date: { run: async (args, ctx) => ctx.done(await shown(ctx, quickForms.date(args), 'ask_date')) },
      save_form: {
        async run(args, ctx) {
          const problems = formProblems(args.form.type);
          if (problems.length > 0) { return ctx.invalid([{ path: 'form.type', message: problems.join(' ') }]); }
          const visibility = args.visibility ?? 'private';
          const shareWith: ActorId[] = visibility === 'shared' ? [...new Set(args.with ?? [])] : [];
          if (visibility === 'shared' && shareWith.length === 0) { return ctx.invalid([{ path: 'with', message: 'Name the people or groups to share it with.' }]); }
          const kept = await keepForm(ctx.fns.saveFn, { name: args.name, description: args.description, form: args.form, askedFor: args.askedFor, share: { visibility, with: shareWith } }, s.INPUT_NAME_TRIES);
          if (kept === undefined) { return ctx.fail('caller', `Every name tried for "${args.name}" is taken; give it another name.`, { code: SAVE_FN_TAKEN }); }
          ctx.log.info('input.saved', { form: kept.fn, visibility });
          await ctx.emit('form.saved', { fn: kept.fn, title: args.form.title, fields: fieldsOf(args.form.type).length, how: 'save_form', by: ctx.run.user.id });
          return ctx.done({ fn: QualifiedName.parse(kept.fn), name: args.name.trim() });
        },
      },
      get_input: {
        async run(args, ctx) {
          const state = new FormAuthoring({
            search: (query) => ctx.searchFns(query),
            getFn: async (fn) => await ctx.fns.getFn({ fn: QualifiedName.parse(fn) }),
            readForm,
            maxFields: ctx.config.maxFields ?? s.INPUT_MAX_FIELDS,
            keep: async (form, askedFor) => {
              // a new form is the person's own until they share it from under the form
              const kept = await keepForm(ctx.fns.saveFn, { name: form.title, description: form.description === '' ? form.title : form.description, form, askedFor, share: { visibility: 'private', with: [] } }, s.INPUT_NAME_TRIES);
              if (kept === undefined) { throw new Error(`Every name tried for "${form.title}" is taken; give the form another title.`); }
              await ctx.emit('form.saved', { fn: kept.fn, title: form.title, fields: fieldsOf(form.type).length, how: 'get_input', by: ctx.run.user.id });
              return kept;
            },
          });
          // #region authoring-run
          try {
            const { result } = await formAuthoring.run(await ctx.ai(), args.detailedDescription, state);
            const form = state.form;
            if (form === undefined) { return ctx.fail('caller', `The form authoring agent kept ${result.fn} without its form.`); }
            return ctx.done({ ...await shown(ctx, form, 'get_input', result.fn), call: result.call });
          } catch (error) {
            if (!(error instanceof AuthoringError)) { throw error; }
            const last = error.problems.length === 0 ? '' : ` Its last problems: ${error.problems.join(' ')}`;
            return ctx.fail('caller', `No form was made: ${error.message}${last} Describe the fields differently or more exactly.`);
          }
          // #endregion authoring-run
        },
      },
    },
    kinds: {
      form: {
        // showing a form calls no model: free, whatever the payload
        estimate: (_payload, input) => Promise.resolve({ min: 0, typical: 0, max: 0, basis: 'free', runs: input.history?.runs ?? 0 }),
        check: (payload) => Promise.resolve(formProblems(payload.type)),
        describe: (payload) => Promise.resolve({
          args: wireType(g.obj({})),
          returns: wireType(Asked),
          deps: [],
          operations: { cancel: true, pause: false, undo: false, background: false },
          // called with nothing: the example shows what a filled form answers
          examples: [{ args: {}, note: `Shows the form "${payload.title}". The person's answers come in their next message, filled like ${JSON.stringify(sampleOf(payload.type))}.` }],
        }),
        run: async (payload, _args, ctx) => ctx.done(encodeValue(Asked, await shown(ctx, parseValue(input.kinds.form.payload, payload), 'form', ctx.run.fn))),
      },
    },
  };
}
