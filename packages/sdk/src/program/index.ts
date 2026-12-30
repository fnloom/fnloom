/**
 * `@fnloom/sdk/program`: the gin program runtime the `code` and `api` systems share: the
 * session artifact (`ProgramScope`), the validation pipeline (`checkProgram`), the scope-read walk (`programFacts`),
 * execution within limits (`runProgram`, `programEnv`), a program kind's shared check, describe deps and cached run check
 * (`programKind`), and the authoring tools both program-writing agents use on the
 * SDK's `authoringAgent` (`programTools`, `testTool`, `ProgramAuthoring`).
 */
export { programDefaults, programEnv, type ProgramDefaultsValue, type ProgramLimitsValue, type ProgramSettings } from './env.ts';
export {
  ARGS_SCOPE, FNS_SCOPE, PROGRAM_GRAMMAR, ProgramError, ProgramScope, checkProgram, fnCallText, fnCandidates, storedProgramScope, typeClosure, fnPath, programFacts, programLocals, runProgram, typeNamesIn,
  type NamedTypeDef, type ProgramCheck, type ProgramLookups, type ProgramExpectations, type ProgramFacts, type ProgramFn, type ProgramLocals, type ProgramRun,
} from './runtime.ts';
export { ProgramAuthoring, modeOf, previewText, programTools, testTool, type ProgramHost, type ProgramSession, type ProgramSignature } from './tools.ts';
export { calleesMode, hubProgramHost, kindCheckLookups, kindRunLookups, type AuthoringHub, type DeclaredFn, type KindRunHub } from './lookups.ts';
export {
  ProgramCheckCache, ProgramKind, authoringFailure, programKind, type CheckedPrograms, type KindProgramCheck, type ProgramKindSpec, type ProgramRunCtx,
} from './kind.ts';
