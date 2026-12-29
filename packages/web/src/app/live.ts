/**
 * Keeping a page alive: run `refresh` every `every` ms while the component is mounted, the page is in view and
 * `active()` says so (a tab that is open, a dialog that shows, a job that still runs), and once more as soon as the
 * page comes back into view while it is active. A page in the background (a hidden tab, a phone's installed app out
 * of sight) asks the hub nothing; the timer itself runs only while it is active.
 */
import { onBeforeUnmount, onMounted, watch } from 'vue';

export function useLive(refresh: () => void, every: number, active: () => boolean = () => true): void {
  let timer: ReturnType<typeof setInterval> | undefined;
  let mounted = false;
  const visible = (): boolean => document.visibilityState !== 'hidden';
  const arm = (): void => {
    clearInterval(timer);
    timer = undefined;
    if (mounted && active()) { timer = setInterval(() => { if (visible()) { refresh(); } }, every); }
  };
  const onVisibility = (): void => { if (visible() && active()) { refresh(); } };
  onMounted(() => {
    mounted = true;
    arm();
    document.addEventListener('visibilitychange', onVisibility);
  });
  // a timer only while active: what turns it on reads what it needs itself, so turning on asks nothing at once
  watch(active, arm);
  onBeforeUnmount(() => {
    mounted = false;
    clearInterval(timer);
    document.removeEventListener('visibilitychange', onVisibility);
  });
}
