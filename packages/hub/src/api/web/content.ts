/**
 * The content slice: presigned uploads (the browser `PUT`s the bytes, then `uploaded` hashes them into a content
 * ref it can send as a `file` part) and dictation: an uploaded recording is heard by the dictation role's model
 * (`hub.models.roles`, `dictate` with the model engine), through the model gateway, so it is recorded as a
 * `ModelCall` like every model call. While dictation is in the browser or off, `transcribe` answers 501.
 *
 * When the dictation model streams (`ChatCapabilities.dictation.streaming`), the composer uses `dictate` instead: the
 * recording comes as PCM pieces while it is made, goes on to the model (aeye's `transcribe.live`: as it comes for a
 * model that hears live, as one clip when it ends otherwise), and what was heard streams back; one `ModelCall` too.
 *
 * Dictation is charged to the person speaking (their budgets and the hub's); a budget that refuses it answers 402
 * `OVER_BUDGET` with why, which the composer shows ("Over budget: …").
 */
import { reject } from '@ayepi/core';
import { plugin } from '@ayepi/plugin';
import { contentSlice, DICTATION_SAMPLE_RATE, type DictationAudio, type DictationHeard } from '@fnloom/core';
import type { HubServices } from '../../boot/index.ts';
import { BudgetRefused, causeOf } from '../../execution/errors.ts';
import { mayGiveContent } from '../../resources/ownership.ts';
import type { FullHandlers } from './access.ts';
import type { authPlugin } from './auth.ts';

/** What dictation recordings are recorded as (their `ModelCall.purpose`). */
export const DICTATION_PURPOSE = 'dictation';

/** A budget's refusal of dictation as the 402 the composer shows; any other failure as it is. */
export function overBudget(error: unknown): unknown {
  const refused = causeOf(error, BudgetRefused);
  return refused === undefined ? error : reject(402, 'OVER_BUDGET', `Over budget: ${refused.message}`);
}

/** The dictation role's model and language, or a 501 refusal while dictation has no model. */
async function dictationModel(hub: HubServices): Promise<{ language?: string | undefined }> {
  const role = await hub.models.roles.get('dictate');
  const resolved = role.resolved !== undefined && 'model' in role.resolved ? role.resolved : undefined;
  if (resolved === undefined) { throw reject(501, 'NO_TRANSCRIPTION', 'dictation has no transcription model (an admin chooses one under model roles)'); }
  return { language: role.choice?.role === 'dictate' ? role.choice.language : undefined };
}

/** The PCM of streamed dictation pieces. */
async function* pcmOf(pieces: AsyncIterable<DictationAudio>): AsyncIterable<Uint8Array> {
  for await (const piece of pieces) {
    const bytes = Buffer.from(piece.pcm, 'base64');
    if (bytes.byteLength > 0) { yield new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength); }
  }
}

/** The content plugin. */
export function contentPlugin(hub: HubServices, auth: ReturnType<typeof authPlugin>) {
  const { content } = hub.api;
  return plugin({ name: 'web.content', spec: contentSlice, requires: [auth] })
    .handlers((): FullHandlers<typeof contentSlice> => ({
      upload: ({ data }) => content.presignUpload({ mime: data.mime, size: data.size }),
      uploaded: async ({ data, user }) => {
        const ref = await content.finish(data.upload, user.id);
        hub.log.info('content.uploaded', { user: user.id, hash: ref.hash, size: ref.size });
        return ref;
      },
      transcribe: async ({ data, user, signal }) => {
        const { language } = await dictationModel(hub);
        if (!data.audio.mime.startsWith('audio/')) { throw reject(422, 'NOT_AUDIO', `a recording is audio, not ${data.audio.mime}`); }
        const sees = async (uris: readonly string[]): Promise<ReadonlySet<string>> => (await hub.access.scope(user.id)).seesUris(uris);
        if (!(await mayGiveContent({ store: hub.store, content, sees }, data.audio.hash, user.id))) { throw reject(404, 'CONTENT_NOT_FOUND', `no content ${data.audio.hash}; upload it first`); }
        const heard = await hub.models.gateway.forward({
          modality: 'transcribe', audio: data.audio, ...(language === undefined ? {} : { language }),
        }, { purpose: DICTATION_PURPOSE, actor: user.id }, signal, 'dictate').catch((error: unknown) => { throw overBudget(error); });
        if (heard.modality !== 'transcribe') { throw new Error('the transcription answered with another modality'); }
        hub.log.info('content.transcribed', { user: user.id, size: data.audio.size, characters: heard.text.length, call: heard.call });
        return { text: heard.text };
      },
      dictate: async function* ({ stream, user, signal }): AsyncIterable<DictationHeard> {
        const { language } = await dictationModel(hub);
        let heard = '';
        try {
          for await (const part of hub.models.gateway.listen({ audio: pcmOf(stream), sampleRate: DICTATION_SAMPLE_RATE, language }, { purpose: DICTATION_PURPOSE, actor: user.id }, signal, 'dictate')) {
            if ('delta' in part) {
              heard += part.delta;
              yield { type: 'heard', text: heard.trim() };
              continue;
            }
            const { value, call, cost } = part.done;
            hub.log.info('content.dictated', { user: user.id, characters: value.text.length, call });
            yield { type: 'done', text: value.text, call, cost };
          }
        } catch (error) {
          throw overBudget(error);
        }
      },
    }));
}
