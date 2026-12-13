/**
 * The code system's implementation: the `program` kind (check, describe and run through the shared program runtime)
 * and `make_code` (the authoring agent in `authoring.ts`). Nothing is stored here: code fns, who may use them and their
 * versions are the hub's.
 */
import { fnOfModelNameByRule, KindDescription, QualifiedName, splitName, Json } from '@fnloom/core';
import { CODE_KIND, CodeFnSpec, VAULT_SCOPE, vaultReads, vaultType } from '../shared/program.ts';
import { CallFailed, hub, sampleArgs, type FnCtx, type KindCheckCtx, type SystemImpl, type TypesOf } from '@fnloom/sdk';
import {
  ProgramError, calleesMode, programDefaults, checkProgram, hubProgramHost, kindCheckLookups, kindRunLookups, runProgram, storedProgramScope, type ProgramCheck, type ProgramLookups,
} from '@fnloom/sdk/program';
import { AuthoringError } from '@fnloom/sdk/server';
import { code, type CodeContract } from '../shared/index.ts';
import { tryProgram } from './config-checks.ts';
import { CodeAuthoring, codeAuthoring, type EditedCode } from './authoring.ts';
import type { CodeSettings } from './env.ts';

/** Everything the implementation is built from. */
export interface CodeDeps {
  readonly settings: CodeSettings;
}

/** A stored payload checked in the world its lookups give: the scope and what the check found. */
async function checked(spec: CodeFnSpec, lookups: ProgramLookups): Promise<{ check: ProgramCheck; program: Awaited<ReturnType<typeof storedProgramScope>> }> {
  const program = await storedProgramScope({ types: [spec.args, spec.returns, ...(spec.needs ?? []).flatMap((need) => (need.type === undefined ? [] : [need.type]))], programs: [spec.program] }, lookups);
  // the vault entries it declares are in scope as `vault.<name>`, each of its own type
  const owned = new Map([[VAULT_SCOPE, program.parse(vaultType(spec.needs ?? []))]]);
  const check = checkProgram(program, spec.program, { args: spec.args, returns: spec.returns, owned });
  const declared = new Set((spec.needs ?? []).map((need) => need.name));
  const undeclared = vaultReads(spec.program).filter((name) => !declared.has(name));
  if (undeclared.length > 0) {
    return { check: { ...check, problems: [...check.problems, ...undeclared.map((name) => `It reads vault.${name}, which its needs don't declare: add { "name": "${name}" } to needs (with its type, and secret: false for a plain value).`)] }, program };
  }
  return { check, program };
}

/** The payload's problems as the kind reports them: its args must be an obj, and its program must check. */
async function payloadProblems(spec: CodeFnSpec, ctx: KindCheckCtx): Promise<string[]> {
  if (spec.args.name !== 'obj') return ['args must be an obj type.'];
  return (await checked(spec, kindCheckLookups(ctx))).check.problems;
}

/** The fns a run of `make_code` calls. */
type MakeFns = FnCtx<TypesOf<CodeContract['defs']['fns']['make_code']>>['fns'];

/** The code fn `make_code` was asked to change, with its fns loaded and its signature declared. */
async function edited(name: string, fns: MakeFns): Promise<EditedCode | string> {
  // the hub reads a fn name the model wrote back at the boundary; the tools' spelling is read by the rule here too
  const fn = QualifiedName.safeParse(name.includes('/') ? name : fnOfModelNameByRule(name) ?? name);
  if (!fn.success) return `${name} is not a code fn's name: give it as your tools and search hits spell it.`;
  const stored = await fns.getFn({ fn: fn.data });
  const spec = CodeFnSpec.safeParse(stored.payload);
  if (stored.kind !== CODE_KIND || !spec.success) return `${name} is not a code fn, so make_code can't change it.`;
  return { fn: fn.data, spec: spec.data };
}

/** Text cut to `max` characters for an event. */
function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

/** Build the code implementation. */
export function createCodeImpl(_deps: CodeDeps): SystemImpl<CodeContract['defs']> {
  return {
    // the config page's checks (`configComponent.actions`): the machine's limits, and a test run within the page's
    actions: {
      program_defaults: () => Promise.resolve(programDefaults()),
      try_program: (input) => tryProgram(input.limits),
    },
    fns: {
      save_code: {
        async run(args, ctx) {
          // the hub checks the payload with the kind before keeping it
          const saved = await ctx.fns.saveFn({
            kind: CODE_KIND, name: args.name, description: args.description, payload: Json.parse(CodeFnSpec.parse(args.payload)), tags: ['code'],
            ...(args.share === undefined ? {} : { share: args.share }), ...(args.replace === true ? { replace: true } : {}),
          });
          ctx.log.info('code.saved', { fn: saved.fn, version: saved.version });
          await ctx.emit('program.saved', { fn: saved.fn, version: saved.version, how: 'save_code', by: ctx.run.user.id });
          return ctx.done({ fn: saved.fn, version: saved.version });
        },
      },
      make_code: {
        async run(args, ctx) {
          const editing = args.fn === undefined ? undefined : await edited(args.fn, ctx.fns);
          if (typeof editing === 'string') return ctx.fail('caller', editing);
          const getFn = async (fn: QualifiedName) => await ctx.fns.getFn({ fn });
          const state = new CodeAuthoring({
            host: hubProgramHost(ctx, getFn),
            deps: {
              getFn,
              saveFn: async (save) => {
                const saved = await ctx.fns.saveFn({
                  kind: CODE_KIND, name: save.name, description: save.description, instructions: `Asked for: ${args.request}`,
                  payload: save.payload, examples: save.examples, tags: ['code'], ...(save.replace ? { replace: true } : {}),
                });
                await ctx.emit('program.saved', { fn: saved.fn, version: saved.version, how: 'make_code', request: clip(args.request, 300), by: ctx.run.user.id });
                return { fn: saved.fn, version: saved.version };
              },
            },
            ...(editing === undefined ? {} : { editing }),
          });
          let request = args.request;
          if (editing !== undefined) {
            // the program being changed: its fns loaded and its types bound, so the agent edits it as it stands
            await state.preload({ types: [editing.spec.args, editing.spec.returns], programs: [editing.spec.program] });
            request = `${args.request}\n\nChange ${editing.fn} (keep its name ${splitName(editing.fn).local}). Its signature is declared: ${state.program.signature(editing.fn, editing.spec.args, editing.spec.returns)}. Its program: ${JSON.stringify(editing.spec.program)}`;
          }
          try {
            const { result } = await codeAuthoring.run(await ctx.ai(), request, state);
            ctx.log.info('code.authored', { fn: result.fn, reused: result.reused });
            return ctx.done(result);
          } catch (error) {
            if (!(error instanceof AuthoringError)) throw error;
            const last = error.problems.length === 0 ? '' : ` Its last problems: ${error.problems.join(' ')}`;
            await ctx.emit('authoring.failed', { run: ctx.run.id, request: clip(args.request, 300), why: clip(`${error.message}${last}`, 500) });
            return ctx.fail('caller', `No code fn was written: ${error.message}${last} Say more exactly what it should do.`);
          }
        },
      },
    },
    kinds: {
      program: {
        check: (payload, ctx) => payloadProblems(CodeFnSpec.parse(payload), ctx),
        async describe(payload, ctx) {
          const spec = CodeFnSpec.parse(payload);
          const lookups = kindCheckLookups(ctx);
          const { check } = await checked(spec, lookups);
          return KindDescription.parse({
            args: spec.args,
            returns: spec.returns,
            // the fns it calls, and hub/fns_get to read their signatures when it runs
            deps: check.calls.length === 0 ? [] : [...check.calls, hub.fns.fns_get.name],
            // the vault entries it reads: the hub makes the missing ones pending, and checks them on every run
            ...(spec.needs === undefined || spec.needs.length === 0 ? {} : { needs: spec.needs }),
            operations: { cancel: true, pause: false, undo: false, background: false },
            // its own work is free and only reads; calling fns, it does what the strongest of them does
            effects: check.calls.length === 0 ? { mode: 'read', free: true } : { mode: await calleesMode(check.calls, lookups) },
            // its args filled with sample values read off its schema
            examples: [{ args: sampleArgs(spec.args), note: 'Runs the program with sample values: use real ones.' }],
            ...(check.code === undefined ? {} : { readable: { language: 'ts', code: check.code } }),
          });
        },
        async run(payload, args, ctx) {
          const spec = CodeFnSpec.parse(payload);
          const { check, program } = await checked(spec, kindRunLookups(ctx));
          if (check.expr === undefined || check.problems.length > 0) return ctx.fail('fatal', `${ctx.run.fn} no longer checks: ${check.problems.join(' ')}`);
          // the plain values of the entries it declares, read for the run's person (the hub checks they may use each)
          const needs = spec.needs ?? [];
          let read: { readonly values: Readonly<Record<string, Json>> };
          try {
            read = needs.length === 0 ? { values: {} } : await ctx.vault.read(needs.map((need) => need.name));
          } catch (error) {
            return ctx.fail('caller', `The vault refused: ${error instanceof Error ? error.message : String(error)}`, { code: 'vault' });
          }
          const unset = needs.filter((need) => need.optional !== true && read.values[need.name] === undefined).map((need) => need.name);
          if (unset.length > 0) return ctx.fail('caller', `There is no value of ${unset.map((name) => `vault.${name}`).join(', ')} for this run.`, { code: 'vault' });
          try {
            const vault = program.parse(vaultType(needs)).parse(read.values);
            const result = await runProgram({
              program, expr: check.expr, args: spec.args, returns: spec.returns, calls: check.calls, signal: ctx.signal, owned: { [VAULT_SCOPE]: vault }, limits: ctx.config.limits,
              call: async (fn, input): Promise<Json> => ctx.call(fn, input),
            }, args);
            return ctx.done(result);
          } catch (error) {
            if (error instanceof CallFailed) {
              await ctx.emit(code.events['program.failed'], { fn: ctx.run.fn, run: ctx.run.id, kind: 'call_failed', message: clip(error.message, 500) });
              return ctx.fail('caller', `A fn it calls failed: ${error.message}`);
            }
            if (error instanceof ProgramError) {
              await ctx.emit(code.events['program.failed'], { fn: ctx.run.fn, run: ctx.run.id, kind: error.reason, message: clip(error.message, 500) });
              return ctx.fail('caller', error.message);
            }
            throw error;
          }
        },
      },
    },
  };
}
