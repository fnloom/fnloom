/** An element's width, kept as it changes (0 until it is drawn), and whether it is as narrow as a phone. */
import { computed, onBeforeUnmount, onMounted, ref, type Ref } from 'vue';

/** Below this width a view draws for a phone (cards, a stacked panel). */
export const NARROW = 720;

export function useWidth(el: Ref<HTMLElement | null>): { width: Ref<number>; narrow: Readonly<Ref<boolean>> } {
  const width = ref(0);
  let observer: ResizeObserver | undefined;
  onMounted(() => {
    if (el.value === null) { return; }
    width.value = el.value.clientWidth;
    observer = new ResizeObserver((entries) => { width.value = entries[0]?.contentRect.width ?? width.value; });
    observer.observe(el.value);
  });
  onBeforeUnmount(() => { observer?.disconnect(); });
  return { width, narrow: computed(() => width.value > 0 && width.value < NARROW) };
}

/** Whether the screen is as narrow as a phone (`NARROW`), kept as it changes. */
export function usePhone(): Readonly<Ref<boolean>> {
  const query = typeof window === 'undefined' ? undefined : window.matchMedia(`(max-width: ${String(NARROW)}px)`);
  const phone = ref(query?.matches ?? false);
  const update = (event: MediaQueryListEvent) => { phone.value = event.matches; };
  onMounted(() => { query?.addEventListener('change', update); });
  onBeforeUnmount(() => { query?.removeEventListener('change', update); });
  return phone;
}
