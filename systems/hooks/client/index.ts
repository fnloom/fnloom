/**
 * The hooks system's client, typed by its contract: the person's hooks at `/s/hooks/list` and one hook at
 * `/s/hooks/item/<hook>`, the step-by-step builder at `/s/hooks/new` and "My events" at `/s/hooks/events`,
 * drawn with the app's own components (`host.components`), and its config page (`HooksConfig`), which sets the
 * limits in words.
 */
// typescript-eslint can't see the types of .vue modules from .ts files; vue-tsc checks this file
/* eslint-disable @typescript-eslint/no-unsafe-assignment */
import { client } from '@fnloom/sdk';
import { hooks } from '../shared/index.ts';
import BuilderPage from './BuilderPage.vue';
import MyEventsPage from './MyEventsPage.vue';
import HookPage from './HookPage.vue';
import HooksConfig from './HooksConfig.vue';
import HooksPage from './HooksPage.vue';

export default client(hooks, {
  pages: { HooksPage, HookPage, BuilderPage, MyEventsPage },
  configs: { HooksConfig },
});
