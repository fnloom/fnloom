/**
 * The chat's clock: ticks every second while something is running (elapsed times count up), and every half minute
 * otherwise (relative times like "5m" stay true), so an idle thread doesn't redraw every second. Both are the page's
 * shared clocks (`ui/now.ts`): one timer each however many chats and rows read them, stopped while the page is hidden.
 */
import { computed, onBeforeUnmount, onMounted, watch, type Ref } from 'vue';
import { clockNow, joinClock, leaveClock } from '../ui/now.ts';

/** How often the clock ticks, fast and slow, in ms. */
export const TICK = { fast: 1_000, slow: 30_000 } as const;

/**
 * The time now, ticking fast while `fast()` is true. It never goes back: when the fast clock stops, the time it last
 * read stands until the slow clock passes it.
 */
export function useTicker(fast: () => boolean): Readonly<Ref<number>> {
  const quick = clockNow(TICK.fast);
  const slow = clockNow(TICK.slow);
  let joined = false;
  const follow = (on: boolean): void => {
    if (on === joined) { return; }
    joined = on;
    if (on) { joinClock(TICK.fast); } else { leaveClock(TICK.fast); }
  };
  onMounted(() => {
    joinClock(TICK.slow);
    follow(fast());
  });
  watch(fast, (on) => { follow(on); });
  onBeforeUnmount(() => {
    follow(false);
    leaveClock(TICK.slow);
  });
  return computed(() => Math.max(quick.value, slow.value));
}
