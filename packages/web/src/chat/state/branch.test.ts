/** "Branch from here" in the browser: the hub makes the branch, the list hears of it, and a first message goes there. */
import { ApiError } from '@ayepi/core/client';
import { MessageId, SessionId, type SessionSummary } from '@fnloom/core';
import { describe, expect, it } from 'vitest';
import { failingCaller } from '../../test/fakes.ts';
import { fakeChatApi } from '../test/fakes.ts';
import { branchChat, branchRetry, type BranchDeps } from './branch.ts';

const CLIENT = { timeZone: 'UTC', locale: 'en-US', now: 0 } as const;

function deps(prepare: (api: ReturnType<typeof fakeChatApi>) => void = () => undefined): BranchDeps & { listed: SessionSummary[]; api: ReturnType<typeof fakeChatApi> } {
  const api = fakeChatApi();
  prepare(api);
  const listed: SessionSummary[] = [];
  return { api, client: () => CLIENT, remember: (summary) => { listed.push(summary); }, listed };
}

const chat = SessionId.parse('ses_1');
const at = MessageId.parse('msg_ans');

describe('branching a chat', () => {
  it('asks the hub for the branch and puts it in the list at once', async () => {
    const d = deps();
    const made = await branchChat(d, chat, at);
    expect(made).toMatchObject({ ok: true, value: { session: { id: 'ses_branch', branchOf: chat, branchAt: at } } });
    expect(d.api.branchSession.calls).toEqual([[{ session: chat, message: at }]]);
    expect(d.listed.map((s) => s.id)).toEqual(['ses_branch']);
    expect(d.api.send.calls).toHaveLength(0);
  });

  it('sends a retried message again in a branch made before its turn', async () => {
    const d = deps();
    const made = await branchRetry(d, chat, { id: MessageId.parse('msg_ask'), parts: [{ type: 'text', text: 'Again' }], replyAll: true });
    expect(made.ok).toBe(true);
    expect(d.api.branchSession.calls).toEqual([[{ session: chat, message: 'msg_ask', keep: 'before' }]]);
    expect(d.api.send.calls.at(-1)?.[0]).toEqual({ session: 'ses_branch', parts: [{ type: 'text', text: 'Again' }], replyAll: true, client: CLIENT });
  });

  it('says why when the branch can\'t be made, and when its first message can\'t be sent there', async () => {
    const refused = await branchChat(deps((api) => { api.branchSession = failingCaller<'branchSession'>(new ApiError(403, 'forbidden', 'This chat is shared with you to read.')); }), chat, at);
    expect(refused).toEqual({ ok: false, problem: 'This chat is shared with you to read.' });
    const unsent = await branchChat(deps((api) => { api.send = failingCaller<'send'>(new ApiError(409, 'conflict', 'The model is off.')); }), chat, at, { keep: 'before', send: { parts: [{ type: 'text', text: 'x' }] } });
    expect(unsent).toMatchObject({ ok: true, value: { session: { id: 'ses_branch' }, unsent: 'The model is off.' } });
  });
});
