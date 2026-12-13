/**
 * The triggers system's client, typed by its contract: the person's triggers at `/s/triggers/list` and one trigger at
 * `/s/triggers/item/<trigger>`, drawn with the app's own components (`host.components`), and its config page
 * (`TriggersConfig`), which sets the limits in words. The builder, "My events" and the entry points on other pages
 * are the web UI's later piece.
 */
// typescript-eslint can't see the types of .vue modules from .ts files; vue-tsc checks this file
/* eslint-disable @typescript-eslint/no-unsafe-assignment */
import { client } from '@fnloom/sdk';
import { triggers } from '../shared/index.ts';
import TriggerPage from './TriggerPage.vue';
import TriggersConfig from './TriggersConfig.vue';
import TriggersPage from './TriggersPage.vue';

export default client(triggers, {
  pages: { TriggersPage, TriggerPage },
  configs: { TriggersConfig },
});
