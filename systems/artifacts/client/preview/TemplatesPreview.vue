<script setup lang="ts">
/**
 * The Artifacts page's template views with the app's own parts over a hub in memory (`host.ts`), for the screenshot
 * check (`npm run preview:templates -w @fnloom/system-artifacts`): `?view=gallery`, `use` (the form), `agent` (a
 * template the agent writes), `edit` (the slot editor), `template` (one opened), `upload` (what a template keeps of a file), `look` (a template's
 * look put on a deck), `look-only` (a template that is only a look), `picture` (a form with a picture slot) and
 * `samples` (the slot editor with sample values). The shots script draws the sheet's picture and works out the decks in
 * their new looks, and gives them as `sheetPicture` and `dressed`.
 */
import { APP_COMPONENTS, type InputMount, type RunOutcome, type SharedComponents, type SystemClient } from '@fnloom/sdk';
import { Json, type ResourceUri } from '@fnloom/core';
import { provide } from 'vue';
import { z } from 'zod';
import LoadState from '../../../../packages/web/src/admin/components/LoadState.vue';
import AppPage from '../../../../packages/web/src/app/AppPage.vue';
import GinForm from '../../../../packages/web/src/gin/GinForm.vue';
import { GIN_INPUTS } from '../../../../packages/web/src/gin/registry.ts';
import { UiBadge, UiBanner, UiButton, UiIcon, UiImage, UiInput, UiMarkdown, UiSelect, UiTextarea } from '../../../../packages/web/src/ui/index.ts';
import PageRecordPicker from '../../../../packages/web/src/system-pages/PageRecordPicker.vue';
import { IMAGE_RESOLVER } from '../../../../packages/web/src/ui/image/actions.ts';
import { DIAGRAMS } from '../../../../packages/web/src/ui/markdown/diagram.ts';
import { MermaidRenderer } from '../../../../packages/web/src/ui/markdown/mermaid.ts';
import type { ArtifactsContract } from '../../shared/index.ts';
import LibraryPage from '../LibraryPage.vue';
import PictureField from '../PictureField.vue';
import { LOOKS, previewHost, TEMPLATES } from './host.ts';

const props = defineProps<{ view: string; sheetPicture: string; dressed: Readonly<Record<string, string>> }>();
// eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- only the parts these views draw
const components = { Frame: AppPage, LoadState, Badge: UiBadge, Banner: UiBanner, Button: UiButton, Icon: UiIcon, Input: UiInput, Markdown: UiMarkdown, Select: UiSelect, Textarea: UiTextarea, Form: GinForm, Image: UiImage, RecordPicker: PageRecordPicker } as unknown as SharedComponents;
provide(APP_COMPONENTS, components);
const picture: InputMount = { component: PictureField, props: { readonly: false, system: { online: true, send: {}, run: {} } }, decode: (value) => value, encode: (value) => Json.optional().parse(value) };
provide(DIAGRAMS, new MermaidRenderer());
provide(GIN_INPUTS, (type) => (type === 'artifacts/Picture' ? picture : undefined));
provide(IMAGE_RESOLVER, (uri: ResourceUri) => Promise.resolve(uri.endsWith('/sheet.png') ? props.sheetPicture : `/pictures/${uri.slice('hub://resources/'.length)}`));

const PATHS: Readonly<Record<string, readonly string[]>> = {
  gallery: [], use: ['use', 'rec_01JTPL0000000000000000001'], agent: ['use', 'rec_01JTPL0000000000000000006'], edit: ['rec_01JDOC0000000000000000007'], template: ['rec_01JTPL0000000000000000001'],
  upload: [], look: ['rec_01JDEC0000000000000000001'], 'look-only': ['rec_01JTPL0000000000000000007'], picture: ['use', 'rec_01JTPL0000000000000000008'], samples: ['rec_01JTPL0000000000000000008'],
};
/** Puts a look on, as the hub does; the deck in it was worked out by the shots script. */
function outcome(fn: string, args: Json): RunOutcome {
  if (fn !== 'artifacts/apply_look') { return { ok: true, output: null }; }
  const { id, from } = LookArgs.parse(args);
  const version = change(id, { source: props.dressed[from] ?? '' });
  return { ok: true, output: { artifact: { version }, check: { ok: true, errors: 0, warnings: 0, problems: [] }, applied: ['colors', 'type', 'footer'], skipped: [] } };
}
const LookArgs = z.object({ id: z.string(), from: z.string() });
const { host, query, change } = previewHost([...TEMPLATES, ...LOOKS], components, outcome);
if (props.view === 'gallery' || props.view === 'upload') { query['library'] = 'templates'; }
if (props.view === 'edit' || props.view === 'samples') { query['template'] = 'edit'; }
if (props.view === 'look') { query['look'] = 'pick'; }
// eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- nothing here runs through the system's client
const system = { online: true, send: {}, run: {} } as unknown as SystemClient<ArtifactsContract['defs']>;
</script>

<template>
  <LibraryPage page="library" :path="PATHS[view] ?? []" :host="host" :system="system" />
</template>
