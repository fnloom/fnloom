<script setup lang="ts">
/**
 * The Artifacts page's template views with the app's own parts over a hub in memory (`host.ts`), for the screenshot
 * check (`npm run preview:templates -w @fnloom/system-artifacts`): `?view=gallery`, `use` (the form), `agent` (a
 * template the agent writes), `edit` (the slot editor) and `template` (one opened). The shots script draws the sheet's
 * picture and gives it as `sheetPicture`.
 */
import { APP_COMPONENTS, type SharedComponents, type SystemClient } from '@fnloom/sdk';
import { defineComponent, h, provide } from 'vue';
import LoadState from '../../../../packages/web/src/admin/components/LoadState.vue';
import AppPage from '../../../../packages/web/src/app/AppPage.vue';
import GinForm from '../../../../packages/web/src/gin/GinForm.vue';
import { UiBadge, UiBanner, UiButton, UiIcon, UiInput, UiMarkdown, UiSelect, UiTextarea } from '../../../../packages/web/src/ui/index.ts';
import { DIAGRAMS } from '../../../../packages/web/src/ui/markdown/diagram.ts';
import { MermaidRenderer } from '../../../../packages/web/src/ui/markdown/mermaid.ts';
import type { ArtifactsContract } from '../../shared/index.ts';
import LibraryPage from '../LibraryPage.vue';
import { previewHost, TEMPLATES } from './host.ts';

const props = defineProps<{ view: string; sheetPicture: string }>();
const Picture = defineComponent({ inheritAttrs: false, setup: () => () => h('img', { src: props.sheetPicture, alt: '', style: 'display:block;width:100%' }) });
// eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- only the parts these views draw
const components = { Frame: AppPage, LoadState, Badge: UiBadge, Banner: UiBanner, Button: UiButton, Icon: UiIcon, Input: UiInput, Markdown: UiMarkdown, Select: UiSelect, Textarea: UiTextarea, Form: GinForm, Image: Picture } as unknown as SharedComponents;
provide(APP_COMPONENTS, components);
provide(DIAGRAMS, new MermaidRenderer());

const PATHS: Readonly<Record<string, readonly string[]>> = {
  gallery: [], use: ['use', 'rec_01JTPL0000000000000000001'], agent: ['use', 'rec_01JTPL0000000000000000006'], edit: ['rec_01JDOC0000000000000000007'], template: ['rec_01JTPL0000000000000000001'],
};
const { host, query } = previewHost(TEMPLATES, components);
if (props.view === 'gallery') { query['library'] = 'templates'; }
if (props.view === 'edit') { query['template'] = 'edit'; }
// eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- nothing here runs through the system's client
const system = { online: true, send: {}, run: {} } as unknown as SystemClient<ArtifactsContract['defs']>;
</script>

<template>
  <LibraryPage page="library" :path="PATHS[view] ?? []" :host="host" :system="system" />
</template>
