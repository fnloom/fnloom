import type { ModelInfo, ModelsSyncView } from '@fnloom/core';
import { mount } from '@vue/test-utils';
import { afterEach, describe, expect, it } from 'vitest';
import ComposerMeta from '../../chat/components/ComposerMeta.vue';
import ModelPicker from '../../chat/components/ModelPicker.vue';
import { chosenModel, deprecatedText } from '../../chat/logic/models.ts';
import { modelsSyncWords } from '../logic/models-sync.ts';
import ModelsSyncCard from './ModelsSyncCard.vue';
import ModelRows from './ModelRows.vue';

afterEach(() => { document.body.innerHTML = ''; });

const NOW = Date.parse('2026-12-06T15:00:00Z');
const HOUR = 60 * 60 * 1000;
const view = (over: Partial<ModelsSyncView> = {}): ModelsSyncView => ({
  enabled: true, envOff: false, source: 'https://fnloom.com/api/models/v1', using: 'pulled', models: 1300, deprecated: 40, stale: false, syncing: false,
  lastSuccessAt: NOW - 3 * HOUR, lastAttemptAt: NOW - 3 * HOUR, generatedAt: '2026-12-06T05:00:00.000Z', nextAt: NOW + 15 * HOUR, ...over,
});
const OLD: ModelInfo = { id: 'openai/gpt-4', provider: 'openrouter', name: 'GPT-4', capabilities: ['chat'], deprecated: true, deprecatedSince: '2026-12-01' };
const NEW: ModelInfo = { id: 'openai/gpt-6', provider: 'openrouter', name: 'GPT-6', capabilities: ['chat'] };

describe('the daily model list in words', () => {
  it('says how old the list is by its own date, and asks for nothing when it is fresh', () => {
    const words = modelsSyncWords(view(), NOW);
    expect(words.updated).toBe('Model list made 10h ago, from fnloom.com (1300 models, 40 deprecated). Last checked 3h ago.');
    expect(words.blocked).toBeUndefined();
    expect(words.warning).toBeUndefined();
    expect(words.urge).toBe(false);
  });

  it('warns when fnloom.com couldn\'t be reached, and urges a sync once the list is a day old', () => {
    const words = modelsSyncWords(view({ lastError: 'Couldn\'t reach fnloom.com: timeout', stale: true, lastSuccessAt: NOW - 30 * HOUR }), NOW);
    expect(words.warning).toBe('Couldn’t update the model list: Couldn\'t reach fnloom.com: timeout. The hub keeps using the list it has.');
    expect(words.urge).toBe(true);
    expect(words.updated).toMatch(/Last checked yesterday/);
    expect(modelsSyncWords(view({ stale: true }), NOW).urge).toBe(true);
  });

  it('says when the installed list is in use, and when the daily update is off', () => {
    expect(modelsSyncWords(view({ using: 'installed', lastSuccessAt: undefined, deprecated: 0 }), NOW).updated).toBe('Using the model list installed with fnloom (1300 models); it hasn’t been updated from fnloom.com yet.');
    expect(modelsSyncWords(view({ enabled: false, nextAt: undefined }), NOW).schedule).toMatch(/^Off:/);
    expect(modelsSyncWords(view({ enabled: false, envOff: true }), NOW).schedule).toMatch(/FNLOOM_MODELS_SYNC=off/);
  });
});

describe('ModelsSyncCard', () => {
  it('shows the warning, makes Sync now the main action, and switches the daily update', async () => {
    const card = mount(ModelsSyncCard, { props: { view: view({ lastError: 'fnloom.com answered 503', stale: true }), now: NOW } });
    expect(card.get('[data-testid=models-sync-warning]').text()).toContain('fnloom.com answered 503');
    await card.get('[data-testid=models-sync-now]').trigger('click');
    expect(card.emitted('sync')).toHaveLength(1);
    await card.get('[data-testid=models-sync-switch] [role=switch]').trigger('click');
    expect(card.emitted('enabled')?.[0]).toEqual([false]);
  });

  it('can\'t be switched on or synced when the env turned it off, and says why', () => {
    const card = mount(ModelsSyncCard, { props: { view: view({ enabled: false, envOff: true, stale: true }), now: NOW } });
    expect(card.get('[data-testid=models-sync-switch] [role=switch]').attributes('disabled')).toBeDefined();
    expect(card.get('[data-testid=models-sync-now]').attributes('disabled')).toBeDefined();
    expect(card.get('[data-testid=models-sync-blocked]').text()).toContain('FNLOOM_MODELS_SYNC=off');
    expect(modelsSyncWords(view({ envOff: true, stale: true }), NOW).urge).toBe(false);
    expect(card.find('[data-testid=models-sync-warning]').exists()).toBe(false);
  });
});

describe('the deprecated chip', () => {
  it('reads why a model is deprecated', () => {
    expect(deprecatedText(OLD)).toBe('Deprecated: its provider no longer lists it since 2026-12-01. It may stop working; pick another model.');
    expect(deprecatedText(NEW)).toBeUndefined();
    expect(chosenModel({ model: 'openai/gpt-4' }, [NEW, OLD])).toBe(OLD);
  });

  it('shows in Admin › Models and in the model picker', async () => {
    const table = mount(ModelRows, { props: { rows: [OLD, NEW].map((one) => ({ ...one, roles: [] })), providerName: () => 'OpenRouter' } });
    expect(table.findAll('[data-testid=model-deprecated]')).toHaveLength(1);
    const picker = mount(ModelPicker, { props: { models: [OLD, NEW], current: 'default' } });
    await picker.get('[data-testid=model-show-deprecated]').trigger('click');
    const chip = picker.get('[data-testid=model-deprecated]');
    expect(chip.text()).toBe('Deprecated');
    expect(chip.attributes('title')).toContain('no longer lists it');
  });

  it('hides deprecated models from the picker until Show deprecated is on', async () => {
    const picker = mount(ModelPicker, { props: { models: [OLD, NEW], current: 'default', ownChoice: false } });
    const ids = () => picker.findAll('[data-model]').map((row) => row.attributes('data-model'));
    expect(ids()).toEqual([NEW.id]);
    expect(picker.get('[data-testid=model-count]').text()).toBe('1 model');
    const toggle = picker.get('[data-testid=model-show-deprecated]');
    expect(toggle.attributes('aria-pressed')).toBe('false');
    await toggle.trigger('click');
    expect(toggle.attributes('aria-pressed')).toBe('true');
    expect(ids()).toEqual([OLD.id, NEW.id]);
    await toggle.trigger('click');
    expect(ids()).toEqual([NEW.id]);
  });

  it('keeps the chosen model when it is deprecated, marked, with a hint to choose another', () => {
    const picker = mount(ModelPicker, { props: { models: [OLD, NEW], current: `model:${OLD.id}`, ownChoice: false } });
    expect(picker.findAll('[data-model]').map((row) => row.attributes('data-model'))).toEqual([OLD.id, NEW.id]);
    expect(picker.get(`[data-model="${OLD.id}"]`).attributes('aria-selected')).toBe('true');
    expect(picker.get('[data-testid=model-deprecated]').text()).toBe('Deprecated');
    expect(picker.get('[data-testid=model-deprecated-hint]').text()).toContain('Choose another model');
  });

  it('offers no toggle when no model is deprecated', () => {
    const picker = mount(ModelPicker, { props: { models: [NEW], current: 'default' } });
    expect(picker.find('[data-testid=model-show-deprecated]').exists()).toBe(false);
  });

  it('turns the chat\'s model chip into a warning', () => {
    const systems = { total: 1, offline: 0 };
    const meta = mount(ComposerMeta, { props: { agent: 'Chat', fnMode: 'read', model: 'GPT-4', modelWarning: deprecatedText(OLD), systems, background: 0, spent: 0, compact: false } });
    const chip = meta.get('[data-testid=model-chip]');
    expect(chip.classes()).toContain('warn');
    expect(chip.attributes('title')).toContain('Deprecated');
    const fine = mount(ComposerMeta, { props: { agent: 'Chat', fnMode: 'read', model: 'GPT-6', systems, background: 0, spent: 0, compact: false } });
    expect(fine.get('[data-testid=model-chip]').classes()).not.toContain('warn');
  });
});
