/**
 * A web push's payload as a zod schema: the notification's own fields as the hub sends them (`hub/src/api/push.ts`),
 * and a chat notice's part. The service worker reads pushes with `readPushPayload` (`push-payload.ts`), which imports
 * no zod; a test keeps the two agreeing.
 */
import { NoticePush, Notification } from '@fnloom/core';
import type { z } from 'zod';
import type { PushPayload } from './push-payload.ts';

/** What a push carries; a chat notice (`hub/notify_me`) also its buttons, reply, answer token and device options (`notice`). */
export const PushPayloadSchema = Notification.pick({ id: true, title: true, body: true, link: true, reason: true, also: true, key: true, tone: true }).extend({ notice: NoticePush.optional() });

// the hand-written type and the schema's are the same shape: this fails to compile when they drift apart
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
type Holds<T extends true> = T;
export type PushPayloadSchemaMatches = Holds<Same<z.infer<typeof PushPayloadSchema>, PushPayload>>;
