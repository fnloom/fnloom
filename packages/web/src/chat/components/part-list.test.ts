/**
 * A message's parts: a file the hub kept (not a picture) offers "Save to files" from its chip where the person may save
 * into the files system's folders, which asks where through the app's image actions and saves in the chat around it.
 */
import { ContentRef, ResourceUri, type MessagePart } from '@fnloom/core';
import { mount } from '@vue/test-utils';
import { describe, expect, it, vi } from 'vitest';
import { IMAGE_CONTROLLER } from '../../images/app.ts';
import type { ImageActionsController } from '../../images/controller.ts';
import { IMAGE_CHAT, type ImageChat } from '../../ui/image/actions.ts';
import PartList from './PartList.vue';

const PDF = ResourceUri.parse('hub://resources/uploads/2026-12-09/plan.pdf');
const parts: MessagePart[] = [
  { type: 'text', text: 'Here is the plan' },
  { type: 'file', ref: ContentRef.parse({ hash: 'd'.repeat(64), size: 2048, mime: 'application/pdf' }), name: 'plan.pdf', uri: PDF },
  { type: 'file', ref: ContentRef.parse({ hash: 'e'.repeat(64), size: 10, mime: 'text/plain' }), name: 'not-kept.txt' },
];

function shown(canSave: boolean) {
  const saveToFiles = vi.fn(() => Promise.resolve(true));
  // the parts of the app's image actions the chip uses
  const controller: Pick<ImageActionsController, 'canSaveToFiles' | 'saveToFiles'> = { canSaveToFiles: () => canSave, saveToFiles };
  const chat: ImageChat = { session: 'ses_1', attach: () => Promise.resolve(true), ask: () => Promise.resolve(true), run: () => Promise.resolve({ ok: true, output: null }) };
  const list = mount(PartList, { props: { parts, commandName: () => '' }, global: { provide: { [IMAGE_CONTROLLER]: controller, [IMAGE_CHAT]: chat } } });
  return { list, saveToFiles, chat };
}

describe('a kept file in a message', () => {
  it('saves to files from its chip, in the chat around it', async () => {
    const { list, saveToFiles, chat } = shown(true);
    const buttons = list.findAll('[data-testid=file-save]');
    // only the file the hub kept
    expect(buttons).toHaveLength(1);
    expect(buttons[0]?.attributes('aria-label')).toBe('Save plan.pdf to files');
    await buttons[0]?.trigger('click');
    expect(saveToFiles).toHaveBeenCalledWith(chat, PDF, 'plan.pdf');
  });

  it('offers nothing where the person may not save into the files folders', () => {
    expect(shown(false).list.findAll('[data-testid=file-save]')).toHaveLength(0);
  });
});
