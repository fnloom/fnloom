/**
 * `@fnloom/sdk/client-ui`: parts a system's pages share, drawn with the app's own components (`host.components`) so
 * they read like the hub's own pages. Bundled into each system's client build (unlike `@fnloom/sdk`, which the chat
 * shares), so import only what a page draws. Code that runs outside a Vite build imports `@fnloom/sdk/client-ui/state`
 * (no single-file components).
 *
 * - State: `Loaded` (one thing fetched), `Task` (something done), `problemText` (a failed call in one sentence),
 *   `checkPaths` (a schema's issues by field path) and `draftFields` (a form's draft, each field a ref).
 * - The page host and the app's parts for parts under a page: `usePageHost`, `useAppParts`, `useParts`, `plainClick`.
 * - Remote services (the mcp and api systems' admin pages): the sign-in draft and the kept secrets (`remote-config`),
 *   `RemoteAuthFields`, `PairRowsEditor`, `InstanceNameField`, `AddServiceDialog` and `ServiceRows`.
 * - The config kit, for a system's own config component (`system({ configComponent })`), drawn like the app's own
 *   settings: `ConfigPage` (its sections, and a footer with what is unsaved, the problems and Save), `ConfigSection`,
 *   `ConfigField`, `ConfigText`, `ConfigSecret`, `ConfigToggle`, `ConfigNumber` (counts, durations, sizes),
 *   `ConfigChoice`, `ConfigList`, `ConfigPathPicker`, `ConfigPeople` (people and groups by name, kept as ids), `ConfigRecords` (records of a stored type by title, kept as ids),
 *   `ConfigCheck` (its chip's words with `success`), `ConfigStatus`, `ConfigSync` (a syncing system's defaults in words
 *   and the room each person's copy may take), `ConfigAdvanced` and
 *   `ConfigStart`; its logic (`config-kit`) is in the state half.
 */
// the plain TypeScript half, also `@fnloom/sdk/client-ui/state` for code outside a Vite build
export * from './state.ts';
export { default as RemoteAuthFields } from './RemoteAuthFields.vue';
export { default as PairRowsEditor } from './PairRowsEditor.vue';
export { default as InstanceNameField } from './InstanceNameField.vue';
export { default as AddServiceDialog } from './AddServiceDialog.vue';
export { default as ServiceRows } from './ServiceRows.vue';
export { default as ConfigPage } from './ConfigPage.vue';
export { default as ConfigSection } from './ConfigSection.vue';
export { default as ConfigField } from './ConfigField.vue';
export { default as ConfigText } from './ConfigText.vue';
export { default as ConfigSecret } from './ConfigSecret.vue';
export { default as ConfigToggle } from './ConfigToggle.vue';
export { default as ConfigNumber } from './ConfigNumber.vue';
export { default as ConfigChoice } from './ConfigChoice.vue';
export { default as ConfigList } from './ConfigList.vue';
export { default as ConfigPathPicker } from './ConfigPathPicker.vue';
export { default as ConfigPeople } from './ConfigPeople.vue';
export { default as ConfigRecords } from './ConfigRecords.vue';
export { default as ConfigSync } from './ConfigSync.vue';
export { default as ConfigCheck } from './ConfigCheck.vue';
export { default as ConfigStatus } from './ConfigStatus.vue';
export { default as ConfigAdvanced } from './ConfigAdvanced.vue';
export { default as ConfigStart } from './ConfigStart.vue';
