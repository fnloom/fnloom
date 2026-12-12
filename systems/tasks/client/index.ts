/**
 * The tasks system's client, typed by its contract: its pages under `/s/tasks/`: the home (`home`, Tasks in the
 * sidebar: yours, ready now, due soon, overdue, what waits on you, and a quick add), the five views of a board or a
 * filter (`list`, `tree`, `board`, `graph`, `gantt`, one component switched by tabs, the filters in the URL), one task
 * (`task/<id>`) and the setup (`setup/<tab>`: boards, types, categories, players, executors); and its config page (`TasksConfig`, the limits
 * in words). They draw with the
 * app's own components (`host.components`); the graph with Cytoscape, the gantt with the widgets timeline.
 */
// typescript-eslint can't see the types of .vue modules from .ts files; vue-tsc checks this file
/* eslint-disable @typescript-eslint/no-unsafe-assignment */
import { client } from '@fnloom/sdk';
import { tasks } from '../shared/index.ts';
import HomePage from './HomePage.vue';
import SetupPage from './SetupPage.vue';
import TaskPage from './TaskPage.vue';
import TasksConfig from './TasksConfig.vue';
import TasksPage from './TasksPage.vue';

export default client(tasks, {
  pages: { HomePage, TasksPage, TaskPage, SetupPage },
  configs: { TasksConfig },
});
