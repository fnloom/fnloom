/**
 * The current time as a ref that ticks, so relative times ("5m") stay true while a page is open.
 *
 * Every component asking for the same interval shares one clock: one timer for all of them, ticking on the interval's
 * boundaries (every whole second, every half minute), so everything on the page moves together. A clock runs only
 * while someone uses it, and stops while the page is hidden (a tab in the background, a phone's installed app out of
 * sight); coming back reads the time at once and ticks on.
 */
import { computed, onBeforeUnmount, onMounted, shallowRef, type Ref, type ShallowRef } from 'vue';

/** One interval's clock. */
interface Clock {
  readonly now: ShallowRef<number>;
  users: number;
  timer: ReturnType<typeof setTimeout> | undefined;
}

const clocks = new Map<number, Clock>();
const hidden = (): boolean => typeof document !== 'undefined' && document.visibilityState === 'hidden';

function stop(clock: Clock): void {
  clearTimeout(clock.timer);
  clock.timer = undefined;
}

/** Read the time now, then tick on each of the interval's boundaries (unless the page is hidden). */
function run(every: number, clock: Clock): void {
  stop(clock);
  clock.now.value = Date.now();
  if (hidden()) { return; }
  const next = (): void => {
    clock.timer = setTimeout(() => { clock.now.value = Date.now(); next(); }, every - (Date.now() % every));
  };
  next();
}

function onVisibility(): void {
  for (const [every, clock] of clocks) {
    if (clock.users === 0) { continue; }
    if (hidden()) { stop(clock); } else { run(every, clock); }
  }
}

function clockOf(every: number): Clock {
  let clock = clocks.get(every);
  if (clock === undefined) {
    clock = { now: shallowRef(Date.now()), users: 0, timer: undefined };
    clocks.set(every, clock);
  }
  return clock;
}

/** Start using the clock of `every` ms: the first user starts it. */
export function joinClock(every: number): void {
  const clock = clockOf(every);
  clock.users++;
  if (clock.users > 1) { return; }
  if (typeof document !== 'undefined' && [...clocks.values()].filter((one) => one.users > 0).length === 1) { document.addEventListener('visibilitychange', onVisibility); }
  run(every, clock);
}

/** Stop using the clock of `every` ms: the last user stops it. */
export function leaveClock(every: number): void {
  const clock = clocks.get(every);
  if (clock === undefined || clock.users === 0) { return; }
  clock.users--;
  if (clock.users > 0) { return; }
  stop(clock);
  // a clock no one uses says nothing: its next readers start from the time they ask
  clock.now.value = 0;
  if (typeof document !== 'undefined' && [...clocks.values()].every((one) => one.users === 0)) { document.removeEventListener('visibilitychange', onVisibility); }
}

/**
 * The shared clock of `every` ms, as a ref (it ticks only while someone has joined it). Each reader starts from the
 * time it asked, never from the clock's last tick (up to `every` ago, or older while no one used it), so a time that
 * has just passed (a link that expired) reads as passed at once.
 */
export function clockNow(every: number): Readonly<Ref<number>> {
  const clock = clockOf(every);
  const asked = Date.now();
  // a tick from after the time now (the computer's clock was set back) is left out
  return computed(() => { const tick = clock.now.value; return tick > Date.now() ? asked : Math.max(asked, tick); });
}

/** How many clocks tick now (tests). */
export function runningClocks(): number {
  return [...clocks.values()].filter((clock) => clock.timer !== undefined).length;
}

/** The time now, updated every `every` ms while the component is mounted and the page is in view. */
export function useNow(every = 30_000): Readonly<Ref<number>> {
  onMounted(() => { joinClock(every); });
  onBeforeUnmount(() => { leaveClock(every); });
  return clockNow(every);
}
