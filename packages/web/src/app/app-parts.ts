/**
 * The components the root gives every page (`App.vue`): the result view, the resource viewer, the fn modal and the
 * image actions' dialogs. Each loads when it is first drawn, so the app's first page doesn't carry them.
 */
import { defineAsyncComponent } from 'vue';

/** Each part's module. */
const loadTableResult = () => import('../components/tables/TableResult.vue');
const loadFnModal = () => import('../fns/components/FnModal.vue');
const loadResourceViewer = () => import('../resources/ResourceViewer.vue');
const loadImageDialogs = () => import('../images/ImageDialogs.vue');

/* eslint-disable @typescript-eslint/no-unsafe-assignment -- typescript-eslint cannot see the types of these .vue modules; vue-tsc checks each against the props App.vue provides it with */
export const TableResult = defineAsyncComponent(loadTableResult);
export const FnModal = defineAsyncComponent(loadFnModal);
export const ResourceViewer = defineAsyncComponent(loadResourceViewer);
export const ImageDialogs = defineAsyncComponent(loadImageDialogs);
/* eslint-enable @typescript-eslint/no-unsafe-assignment */

/** Load every part's module now (a test that mounts the app, so a part draws as soon as it is asked for). */
export async function loadAppParts(): Promise<void> {
  await Promise.all([loadTableResult(), loadFnModal(), loadResourceViewer(), loadImageDialogs()]);
}
