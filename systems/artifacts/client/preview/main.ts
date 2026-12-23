/** The preview page's entry, in the app's theme: the deck slides, or with `?view=` the Artifacts page's template views and a document's. */
import '../../../../packages/web/src/ui/styles/tokens.css';
import '../../../../packages/web/src/ui/styles/base.css';
import { createApp } from 'vue';
import DocumentPreview from './DocumentPreview.vue';
import Preview from './Preview.vue';
import TemplatesPreview from './TemplatesPreview.vue';

const view = new URLSearchParams(location.search).get('view');
const sheetPicture: unknown = Reflect.get(globalThis, 'sheetPicture');
(view === null ? createApp(Preview) : view.startsWith('document') ? createApp(DocumentPreview, { view }) : createApp(TemplatesPreview, { view, sheetPicture: typeof sheetPicture === 'string' ? sheetPicture : '' })).mount('#app');
