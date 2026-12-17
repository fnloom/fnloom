/**
 * A choice the person makes once per place and finds again next time (how a fn call's result shows in the run's
 * details, Viewer or Source): kept in this browser's storage under `fnloom.view.<place>`, and shared live between the
 * components of one place on the page. A place that isn't named is not remembered.
 */
import { effectScope, ref, watch, type Ref } from 'vue';

const PREFIX = 'fnloom.view.';
/** One ref per place, so every viewer of a place follows the same choice. */
const live = new Map<string, Ref<string>>();

function storage(): Storage | undefined {
  try {
    return typeof localStorage === 'undefined' ? undefined : localStorage;
  } catch {
    return undefined;
  }
}

/** The remembered choice of a place (`''` while none is), live; writing it remembers it. */
export function rememberedView(place: string): Ref<string> {
  if (place === '') { return ref(''); }
  const known = live.get(place);
  if (known !== undefined) { return known; }
  const choice = ref(storage()?.getItem(PREFIX + place) ?? '');
  // a scope of its own, so the choice keeps being saved after the component that first asked for it is gone
  effectScope(true).run(() => watch(choice, (next) => {
    try { storage()?.setItem(PREFIX + place, next); } catch { /* storage full or refused: the choice lasts this page */ }
  }));
  live.set(place, choice);
  return choice;
}

/** Forget every remembered place (tests). */
export function forgetViews(): void {
  live.clear();
}
