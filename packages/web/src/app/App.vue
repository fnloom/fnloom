<script setup lang="ts">
/**
 * The root: the shell, which draws the current page, with what every page shares: the browser's named gin types for
 * every form, the systems' components for their named types, the resource viewer for systems' renderers, the visuals
 * every result view ranks (systems' contributions, the widgets system's charts among them), the one fn modal
 * (`?fn=` on any page), which every `FnPill` opens, and the image actions every picture offers, with their dialogs (the
 * markup component, the chat picker).
 */
import { APP_COMPONENTS, RESOURCE_VIEWER, RESULT_VIEW } from '@fnloom/sdk';
import { RESULTS_HOST } from '../components/results/builtin.ts';
import { SHARED_COMPONENTS } from '../system-pages/shared.ts';
import { provide } from 'vue';
import { useRouter } from 'vue-router';
import { GIN_INPUTS } from '../gin/registry.ts';
import { GIN_TYPES } from '../gin/types.ts';
import { ITEM_VERSIONS } from '../components/versions/versions.ts';
import { provideFnModal } from '../fns/state/fn-modal.ts';
import { useStores } from '../state/stores.ts';
import AppShell from './AppShell.vue';
import { OUTSIDE_IMAGES } from '../ui/markdown/images.ts';
import { useLeaveWhenSignedOut } from './signOut.ts';
import { IMAGE_ACTIONS, IMAGE_RESOLVER } from '../ui/image/actions.ts';
import { createImageActions, IMAGE_CONTROLLER } from '../images/app.ts';
import { FnModal, ImageDialogs, ResourceViewer, TableResult } from './app-parts.ts';

const stores = useStores();
const { chat, itemVersions, session, outsideImages } = stores;
// markdown images from outside the hub wait for a click unless the admin's setting says to load them
provide(OUTSIDE_IMAGES, () => outsideImages.value.value);
provide(GIN_TYPES, chat.types);
// every item's version history (a fn, type, context item or part) reads from the hub
provide(ITEM_VERSIONS, itemVersions);
// a system's component for its named type draws values of that type everywhere: forms, run cards, config forms
provide(GIN_INPUTS, (type) => chat.renderers.inputView(type));
// a system's renderer shows any resource with the hub's viewer
// eslint-disable-next-line @typescript-eslint/no-unsafe-argument -- typescript-eslint cannot see the types of .vue modules; vue-tsc checks this against ResourceViewerProps
provide(RESOURCE_VIEWER, ResourceViewer);
// systems' result renderers draw with the app's result view and controls wherever a run card is (a chat, a system page)
// eslint-disable-next-line @typescript-eslint/no-unsafe-argument -- typescript-eslint cannot see the types of .vue modules; vue-tsc checks this against ResultViewProps
provide(RESULT_VIEW, TableResult);
provide(APP_COMPONENTS, SHARED_COMPONENTS);
// every page's result views rank the same visuals: the table and value cards, and what connected systems contribute
// (the widgets system's charts), as the chat does; a page may provide its own host over this one
provide(RESULTS_HOST, chat.visuals);
useLeaveWhenSignedOut();
// one fn modal for the whole app, bound to the URL (it reads the hub, so only once signed in)
const router = useRouter();
const fnModal = provideFnModal(router);
// every picture's actions (the app's own and the loaded systems'), and the dialogs they open
const images = createImageActions(stores, router);
provide(IMAGE_ACTIONS, images);
provide(IMAGE_CONTROLLER, images);
provide(IMAGE_RESOLVER, (uri) => stores.resources.pictureUrl(uri));
</script>

<template>
  <AppShell />
  <FnModal v-if="fnModal.name.value && session.signedIn.value" :modal="fnModal" :fn="fnModal.name.value" />
  <ImageDialogs v-if="session.signedIn.value" :controller="images" />
</template>
