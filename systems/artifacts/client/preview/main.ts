/** The deck preview page's entry: the chat's theme and the deck slides, drawn with the app's own Markdown. */
import '../../../../packages/web/src/ui/styles/tokens.css';
import '../../../../packages/web/src/ui/styles/base.css';
import { createApp } from 'vue';
import Preview from './Preview.vue';

createApp(Preview).mount('#app');
