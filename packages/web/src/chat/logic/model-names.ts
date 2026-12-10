/**
 * Model names as the chat shows them (`core/model-visibility.ts`): a model's friendly name from the hub's model list
 * (its id on hover), the model a chat's next turn will use for the status bar ("Claude Sonnet 5.5", "Auto → Nemotron
 * 3.5 Super"), and the quiet tag on an answer naming the models that wrote it. A blank name is one the hub hides from
 * this person: nothing is shown for it. Pure, so it is tested alone.
 */
import { HIDDEN_MODEL, type AnswerModel, type ChatModelView, type ModelUse } from '@fnloom/core';
import { chosenModel, type ChatModel } from './models.ts';

/** A model's friendly name from the hub's list, else its id; blank for a hidden one. */
export function modelName(model: string, provider: string | undefined, models: readonly ChatModel[]): string {
  if (model === HIDDEN_MODEL) { return ''; }
  const known = chosenModel({ model, ...(provider === undefined || provider === '' ? {} : { provider }) }, models)
    ?? models.find((m) => `${m.provider}/${m.id}` === model);
  return known?.name ?? model;
}

/** A model as its id says it, for a tooltip: `id · provider`. */
export function modelId(model: string, provider?: string): string {
  return provider === undefined || provider === '' || model.startsWith(`${provider}/`) ? model : `${model} · ${provider}`;
}

/** What one model call used, in words: its model, and for a router the model it picked ("Auto → Nemotron"). */
export function useName(use: Pick<ModelUse, 'model' | 'provider' | 'routedTo'>, models: readonly ChatModel[]): string {
  if (use.model === HIDDEN_MODEL) { return ''; }
  if (use.routedTo === undefined) { return modelName(use.model, use.provider, models); }
  return `Auto → ${modelName(use.routedTo, use.provider, models)}`;
}

/** The ids of a call, for its tooltip: the model asked for and, for a router, the one it picked. */
export function useTitle(use: Pick<ModelUse, 'model' | 'provider' | 'routedTo'>): string {
  if (use.model === HIDDEN_MODEL) { return ''; }
  return use.routedTo === undefined ? modelId(use.model, use.provider) : `${modelId(use.model, use.provider)} → ${use.routedTo}`;
}

/** The status bar's model: its words, the tooltip (ids and how it is chosen), and whether it is chosen automatically. */
export interface ChatModelWords {
  readonly text: string;
  readonly title: string;
  readonly auto: boolean;
}

/**
 * The model a chat's next turn will use, in words, from what the hub said: undefined while it hasn't said, or when it
 * hides model names from this person. An automatic choice says so and what it came to last time.
 */
export function chatModelWords(view: ChatModelView | undefined, models: readonly ChatModel[]): ChatModelWords | undefined {
  if (view?.shown !== true || view.next === undefined) { return undefined; }
  const { next, last } = view;
  const lastName = last === undefined ? '' : last.routedTo === undefined ? modelName(last.model, last.provider, models) : modelName(last.routedTo, last.provider, models);
  const lastId = last === undefined ? '' : last.routedTo ?? modelId(last.model, last.provider);
  const lastSays = lastName === '' ? '' : ` Last time: ${lastId}.`;
  switch (next.auto) {
    case 'weights':
      return { text: lastName === '' ? 'Auto' : `Auto → ${lastName}`, title: `Automatic: the hub picks a model for each call by cost, speed and accuracy.${lastSays}`, auto: true };
    case 'router': {
      const model = next.model ?? '';
      // what the router picked last, when the chat's last call went to this same router
      const picked = last !== undefined && last.model === model && last.routedTo !== undefined ? modelName(last.routedTo, last.provider, models) : '';
      return { text: picked === '' ? 'Auto' : `Auto → ${picked}`, title: `Automatic: ${modelId(model, next.provider)} picks a model for each call.${picked === '' ? '' : ` Last time: ${last?.routedTo ?? ''}.`}`, auto: true };
    }
    case 'category': {
      const name = next.model === undefined ? `${next.category ?? ''} models` : modelName(next.model, next.provider, models);
      return { text: name, title: `The first model of the ${next.category ?? ''} category${next.model === undefined ? '' : `: ${modelId(next.model, next.provider)}`}.${lastSays}`, auto: false };
    }
    case undefined: {
      const model = next.model ?? '';
      return { text: modelName(model, next.provider, models), title: `${modelId(model, next.provider)}${SOURCE_WORDS[next.source]}`, auto: false };
    }
  }
}

/** Where a chosen model comes from, after its id in the tooltip. */
const SOURCE_WORDS: Record<NonNullable<ChatModelView['next']>['source'], string> = {
  chat: ' (this chat’s choice)',
  agent: ' (its agent’s choice)',
  person: ' (your default)',
  role: ' (the hub’s Chat model)',
  default: ' (the hub’s default model)',
};

/** An answer's model tag: its words (the agent's models, then its subagents'), and every model with its calls on hover. */
export function answerModelWords(used: readonly AnswerModel[] | undefined, models: readonly ChatModel[]): { readonly text: string; readonly title: string } | undefined {
  const shown = (used ?? []).filter((one) => one.model !== HIDDEN_MODEL);
  if (shown.length === 0) { return undefined; }
  const names = (subagent: boolean): string[] => [...new Set(shown.filter((one) => one.subagent === subagent).map((one) => useName(one, models)))];
  const own = names(false);
  const subs = names(true);
  const text = [own.join(', '), subs.length === 0 ? '' : `subagent${subs.length === 1 ? '' : 's'}: ${subs.join(', ')}`].filter((part) => part !== '').join(' · ');
  const title = shown.map((one) => {
    const calls = `${String(one.calls)} call${one.calls === 1 ? '' : 's'}${one.failed > 0 ? `, ${String(one.failed)} failed` : ''}`;
    return `${useName(one, models)} (${useTitle(one)}): ${calls}${one.subagent ? ', a subagent' : ''}`;
  }).join('\n');
  return { text, title };
}
