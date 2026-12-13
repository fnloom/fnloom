/**
 * The triggers system's client, typed by its contract: the person's triggers at `/s/triggers/list` and one trigger at
 * `/s/triggers/item/<trigger>`, the step-by-step builder at `/s/triggers/new` and "My events" at `/s/triggers/events`,
 * drawn with the app's own components (`host.components`), and its config page (`TriggersConfig`), which sets the
 * limits in words.
 */
// typescript-eslint can't see the types of .vue modules from .ts files; vue-tsc checks this file
/* eslint-disable @typescript-eslint/no-unsafe-assignment */
import { client } from '@fnloom/sdk';
import { triggers } from '../shared/index.ts';
import BuilderPage from './BuilderPage.vue';
import MyEventsPage from './MyEventsPage.vue';
import TriggerPage from './TriggerPage.vue';
import TriggersConfig from './TriggersConfig.vue';
import TriggersPage from './TriggersPage.vue';

export default client(triggers, {
  pages: { TriggersPage, TriggerPage, BuilderPage, MyEventsPage },
  configs: { TriggersConfig },
});
