/**
 * How much room there is above a spot on screen, for whatever opens above the message box (the `/`, `!` and `@`
 * pickers; any panel placed there): from the spot up to the top of what is on screen (the visual viewport, so a
 * phone's keyboard and a scrolled page are counted), less a margin. `UiAboveInput` sizes itself to it, so a long list
 * scrolls instead of being cut off.
 */
import { onBeforeUnmount, onMounted, ref, type Ref } from 'vue';

/** The room above `bottom` (a spot's y on the page), down to `least`: never negative, never under the least. */
export function roomAbove(bottom: number, viewportTop: number, margin: number, least: number): number {
  return Math.max(least, Math.floor(bottom - viewportTop - margin));
}

/** The room above an element's bottom edge, kept up to date as the window, the keyboard or the page move. */
export function useRoomAbove(el: Ref<HTMLElement | null | undefined>, options: { readonly margin?: number; readonly least?: number } = {}): Ref<number | undefined> {
  const room = ref<number | undefined>(undefined);
  const margin = options.margin ?? 8;
  const least = options.least ?? 120;
  const measure = (): void => {
    const node = el.value;
    if (node === null || node === undefined) { return; }
    room.value = roomAbove(node.getBoundingClientRect().bottom, window.visualViewport?.offsetTop ?? 0, margin, least);
  };
  onMounted(() => {
    measure();
    window.addEventListener('resize', measure);
    window.visualViewport?.addEventListener('resize', measure);
    window.visualViewport?.addEventListener('scroll', measure);
  });
  onBeforeUnmount(() => {
    window.removeEventListener('resize', measure);
    window.visualViewport?.removeEventListener('resize', measure);
    window.visualViewport?.removeEventListener('scroll', measure);
  });
  return room;
}
