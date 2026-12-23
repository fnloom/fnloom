<script setup lang="ts">
/**
 * A document in the app's own parts, written by the hub's own code (the preview server answers `/preview-read` with it),
 * for the screenshot check (`npm run preview:documents -w @fnloom/system-artifacts`): `?view=document` (the Artifacts
 * page), `document-plain`, `document-pages`, `document-hostile`, `document-long`, `document-gallery` and `document-use`
 * (documents that are templates), and `document-card` (the chat's card). `?slow` holds the hub's answer back, to see what shows before it.
 */
import { Json, type ResourceUri } from '@fnloom/core';
import { APP_COMPONENTS, CHAT_HOST, RESULT_VIEW, type ResultViewProps, type SharedComponents, type SystemClient } from '@fnloom/sdk';
import { defineComponent, h, provide, ref } from 'vue';
import LoadState from '../../../../packages/web/src/admin/components/LoadState.vue';
import AppPage from '../../../../packages/web/src/app/AppPage.vue';
import GinForm from '../../../../packages/web/src/gin/GinForm.vue';
import { UiBadge, UiBanner, UiButton, UiIcon, UiImage, UiInput, UiMarkdown, UiSelect, UiTextarea } from '../../../../packages/web/src/ui/index.ts';
import { IMAGE_RESOLVER } from '../../../../packages/web/src/ui/image/actions.ts';
import { DIAGRAMS } from '../../../../packages/web/src/ui/markdown/diagram.ts';
import { MermaidRenderer } from '../../../../packages/web/src/ui/markdown/mermaid.ts';
import type { ArtifactsContract, ArtifactViewValue } from '../../shared/index.ts';
import ArtifactCard from '../ArtifactCard.vue';
import LibraryPage from '../LibraryPage.vue';
import { HOSTILE, LONG, PLAIN, STYLED } from './documents.ts';
import { previewHost, TEMPLATES } from './host.ts';

const props = defineProps<{ view: string }>();
const slow = new URLSearchParams(location.search).has('slow');
const ID = 'rec_01JDOC0000000000000000001';
const SOURCES: Readonly<Record<string, string>> = { 'document-plain': PLAIN, 'document-hostile': HOSTILE, 'document-long': LONG };
const source = SOURCES[props.view] ?? STYLED;

/** A chart to click, as the app's result view is one. */
const Chart = defineComponent((shown: ResultViewProps) => {
  const picked = ref(0);
  const bar = (high: number, index: number) => h('button', {
    type: 'button', 'data-testid': 'bar', 'aria-label': `Month ${String(index + 1)}`, onClick: () => { picked.value = index; },
    style: { flex: 1, border: 0, height: `${String(high * 9)}%`, background: picked.value === index ? 'var(--accent)' : 'var(--border-strong)' },
  });
  return () => h('div', { style: { display: 'grid', gap: '8px', padding: '12px', border: '1px solid var(--border)', borderRadius: '8px', background: 'var(--surface)', color: 'var(--text)' } }, [
    h('strong', shown.title), h('div', { style: { display: 'flex', gap: '6px', alignItems: 'end', height: '120px' } }, [5, 8, 6, 9, 7, 11].map(bar)),
    h('span', { style: { color: 'var(--text-dim)', fontSize: '13px' } }, `Month ${String(picked.value + 1)}`),
  ]);
}, { props: ['value', 'title', 'fn', 'args', 'viewKey', 'keepLook'] });

// eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- only the parts these views draw
const components = { Frame: AppPage, LoadState, Badge: UiBadge, Banner: UiBanner, Button: UiButton, Icon: UiIcon, Input: UiInput, Markdown: UiMarkdown, Select: UiSelect, Textarea: UiTextarea, Form: GinForm, Image: UiImage } as unknown as SharedComponents;
provide(APP_COMPONENTS, components);
provide(DIAGRAMS, new MermaidRenderer());
provide(RESULT_VIEW, Chart);
const DRAWN_PAGE = 'hub://resources/page-';
provide(IMAGE_RESOLVER, (uri: ResourceUri) => Promise.resolve(uri.startsWith(DRAWN_PAGE) ? `/preview-page/${uri.slice(DRAWN_PAGE.length)}` : `/pictures/${uri.slice('hub://resources/'.length)}`));

/** The hub's answer to a read, from its own code. */
async function read(fn: string, args: Json): Promise<Json | undefined> {
  if (fn === 'widgets/draw') { return { title: 'Sales', result: { title: 'Sales' }, readAt: 0 }; }
  if (fn !== 'artifacts/preview' && fn !== 'artifacts/render') { return undefined; }
  if (slow) { await new Promise((done) => { setTimeout(done, 3_000); }); }
  const answer = await fetch('/preview-read', { method: 'POST', body: JSON.stringify({ fn, args }) });
  return Json.parse(await answer.json());
}

const { host, query } = previewHost([{ id: ID, value: { kind: 'document', title: 'Quarterly review', about: 'What went well and what comes next.', source } }, ...TEMPLATES], components, undefined, read);
if (props.view === 'document-pages') { query['tab'] = 'pages'; }
if (props.view === 'document-gallery') { query['library'] = 'templates'; }
const PATHS: Readonly<Record<string, readonly string[]>> = { 'document-gallery': [], 'document-use': ['use', 'rec_01JTPL0000000000000000001'] };
const card = props.view === 'document-card';
if (card) {
  provide(CHAT_HOST, {
    ask: () => Promise.resolve(true), settled: () => Promise.resolve({ ok: true, output: null }), navigate: () => undefined, attach: () => Promise.resolve(true),
    read: async (fn, args) => await read(fn, Json.parse(args)) ?? null,
  });
}
// eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- nothing here runs through the system's client
const system = { online: true, send: {}, run: {} } as unknown as SystemClient<ArtifactsContract['defs']>;
const artifact: ArtifactViewValue = { id: ID, kind: 'document', title: 'Quarterly review', about: 'What went well and what comes next.', tags: [], version: 1, updatedAt: new Date(Date.UTC(2026, 11, 22)), errors: 0, warnings: 0, size: source.length };
</script>

<template>
  <main v-if="card" class="chat"><ArtifactCard :artifact="artifact" :check="{ ok: true, errors: 0, warnings: 0, problems: [] }" :source="source" :system="system" /></main>
  <LibraryPage v-else page="library" :path="PATHS[view] ?? [ID]" :host="host" :system="system" />
</template>

<style scoped>
.chat { box-sizing: border-box; max-width: 760px; margin: 0 auto; padding: 16px; }
</style>
