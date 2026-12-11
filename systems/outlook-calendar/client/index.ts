/**
 * The Outlook Calendar system's client: its config page (`OutlookCalendarConfig`), drawn by the hub instead of the
 * config form. The calendar's other screens (the Calendar page, its approval cards) are the hub's own.
 */
// typescript-eslint can't see the types of .vue modules from .ts files; vue-tsc checks this file
/* eslint-disable @typescript-eslint/no-unsafe-assignment */
import { client } from '@fnloom/sdk';
import { outlookCalendar } from '../shared/index.ts';
import OutlookCalendarConfig from './OutlookCalendarConfig.vue';

export default client(outlookCalendar, {
  configs: { OutlookCalendarConfig },
});

export { OutlookCalendarConfig };
