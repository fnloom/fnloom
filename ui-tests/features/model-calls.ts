/**
 * Every model call (build 2 design 3.16): the model calls browser with its kind filter (chat, embeddings, images,
 * transcription, speech) in the URL, a call opened beside the list or in a sheet, and a chat call showing what the
 * model saw and said; a chat call past the hub's keep time says its request and answer were removed.
 */
import { BUILD_2_VIEWPORTS, check, feature, find, inEachScheme, open, settle, tid } from '../kit.ts';

export default feature({
  id: 'model-calls', ref: 'build-2 3.16', title: 'Model calls', viewports: BUILD_2_VIEWPORTS,
  async run(ctx) {
    const { page, api } = ctx;
    const chat = (await api.hub.call('modelCalls', { query: { filters: [{ field: 'modality', op: 'is' as const, value: 'chat' }], limit: 1 } })).items[0];
    check(chat !== undefined, 'the hub has made a chat model call');

    await inEachScheme(ctx, async (shot) => {
      await open(ctx, '/admin/model-calls', '[data-testid^="model-call-"]');
      await shot('list');
      await open(ctx, '/admin/model-calls?q=modality:chat', '[data-testid^="model-call-"]');
      const pills = await page.evaluate(() => [...document.querySelectorAll('[data-testid="search-pill"]')].map((el) => el.textContent.trim()));
      check(pills.some((text) => text.toLowerCase().includes('chat')), `the kind filter reads the URL (pills: ${pills.join(', ')})`);
      await shot('chat-only');
      await open(ctx, `/admin/model-calls?call=${chat.id}`, tid('model-call'));
      if (chat.interaction !== undefined) { await find(page, 'llm-call'); }
      await settle(page);
      await shot('opened');
    });

    // a chat call past the hub's keep time says what was removed, and keeps its cost (the mock has one; a fresh hub has none)
    const chats = (await api.hub.call('modelCalls', { query: { filters: [{ field: 'modality', op: 'is' as const, value: 'chat' }], limit: 50 } })).items;
    let pruned: (typeof chats)[number] | undefined;
    for (const one of chats) {
      if (one.interaction === undefined) continue;
      if ((await api.hub.call('llmCall', { id: one.interaction })).prunedAt !== undefined) { pruned = one; break; }
    }
    if (pruned !== undefined) {
      await open(ctx, `/admin/model-calls?call=${pruned.id}`, tid('model-call'));
      const note = await find(page, 'llm-call-pruned');
      check((await note.evaluate((el) => el.textContent)).includes('past the time this hub keeps them'), 'a pruned call says what was removed');
      await settle(page);
      await ctx.shot('pruned');
    }

    const other = (await api.hub.call('modelCalls', { limit: 50 })).items.find((c) => c.modality !== 'chat');
    if (other !== undefined) {
      await open(ctx, `/admin/model-calls?call=${other.id}`, tid('model-call'));
      check(await page.$(tid('llm-call')) === null, 'a call that isn’t chat shows its own units, not a conversation');
      await ctx.shot('other-modality');
    }
  },
});
