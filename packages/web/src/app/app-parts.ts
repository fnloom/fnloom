/**
 * The components the root gives every page (`App.vue`): the result view, the resource viewer, the fn modal and the
 * image actions' dialogs. Each loads when it is first drawn, so the app's first page doesn't carry them.
 */
import { defineAsyncComponent } from 'vue';

/* eslint-disable @typescript-eslint/no-unsafe-assignment -- typescript-eslint cannot see the types of these .vue modules; vue-tsc checks each against the props App.vue provides it with */
export const TableResult = defineAsyncComponent(() => import('../components/tables/TableResult.vue'));
export const FnModal = defineAsyncComponent(() => import('../fns/components/FnModal.vue'));
export const ResourceViewer = defineAsyncComponent(() => import('../resources/ResourceViewer.vue'));
export const ImageDialogs = defineAsyncComponent(() => import('../images/ImageDialogs.vue'));
/* eslint-enable @typescript-eslint/no-unsafe-assignment */
