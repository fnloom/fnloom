/**
 * The Google Calendar system's client: its config page (`GoogleCalendarConfig`), drawn by the hub instead of the
 * config form. The calendar's other screens (the Calendar page, its approval cards) are the hub's own.
 */
// typescript-eslint can't see the types of .vue modules from .ts files; vue-tsc checks this file
/* eslint-disable @typescript-eslint/no-unsafe-assignment */
import { client } from '@fnloom/sdk';
import { googleCalendar } from '../shared/index.ts';
import GoogleCalendarConfig from './GoogleCalendarConfig.vue';

export default client(googleCalendar, {
  configs: { GoogleCalendarConfig },
});

export { GoogleCalendarConfig };
