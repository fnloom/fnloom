/**
 * What every part of a tasks page shares (`provideTasks` on the page, `useTasks` under it): the page host, the setup
 * lists, the person's changes, the clock, a `version` that goes up after each change (the views read again), and the
 * common acts: open a task's panel, move a task to another state (asking for a reason where the move needs one), claim
 * it, assign it, and ask the person for a line of text.
 *
 * The page stays live (`host.live`): every `LIVE_EVERY` ms while it is open and in view, and as soon as it comes back
 * into view, the views read again, so what agents, executors, lapsed leases and other people changed shows without the
 * person doing anything. A read waits while the person is in the middle of something (a prompt open, a change being
 * sent, a card being dragged: `hold`), and happens once they are done.
 */
import type { PageHost } from '@fnloom/sdk';
import { getCurrentInstance, inject, provide, ref, shallowRef, watch, type ComponentInternalInstance, type InjectionKey, type Ref, type ShallowRef } from 'vue';
import type { Assignee, TaskState } from '../shared/index.ts';
import { moveArgs, moveFor } from './logic/board.ts';
import { ActorNames, TaskActions, TaskSetup } from './state.ts';
import { useDark } from './theme.ts';

/** How often an open tasks page reads its tasks again by itself, in ms. */
export const LIVE_EVERY = 15_000;

/** A line of text the page asks for (a reason, a note), answered in its prompt dialog. */
export interface Prompt {
  readonly title: string;
  readonly label: string;
  readonly required: boolean;
  readonly answer: (text: string | undefined) => void;
}

export interface TasksContext {
  readonly host: PageHost;
  readonly setup: TaskSetup;
  readonly actions: TaskActions;
  /** People's names for actor ids, looked up as parts ask for them. */
  readonly names: ActorNames;
  /** The person's actor id. */
  readonly me: string;
  readonly now: Ref<number>;
  /** Goes up after every change the page makes, so what is shown is read again. */
  readonly version: Ref<number>;
  readonly prompt: ShallowRef<Prompt | undefined>;
  /** Open a task: its panel on a view page (`?task=`), else its page. */
  openTask(id: string): void;
  /** Ask for a line of text; undefined when the person cancels. */
  ask(title: string, label: string, required: boolean): Promise<string | undefined>;
  /** Move a task to a state along the allowed moves; true when it moved. */
  move(task: { readonly id: string; readonly name: string; readonly state: TaskState; readonly type?: string | undefined }, to: TaskState): Promise<boolean>;
  claim(task: { readonly id: string; readonly name: string }): Promise<boolean>;
  assign(task: { readonly id: string; readonly name: string }, assignee: Assignee | undefined): Promise<boolean>;
  /** A change made: read again. */
  changed(): void;
  /**
   * The person is in the middle of something the page must not redraw under (a card dragged): live reads wait until
   * the returned release is called, then one read catches up if any came due meanwhile.
   */
  hold(): () => void;
}

const TASKS: InjectionKey<TasksContext> = Symbol('tasks.context');
/** The context a page made, for the page's own setup (a component can't inject what it provides itself). */
const OWN = new WeakMap<ComponentInternalInstance, TasksContext>();

/** Make the page's context and provide it to the parts under it. */
export function provideTasks(host: PageHost, openTask?: (id: string) => void): TasksContext {
  const setup = new TaskSetup(host);
  const dark = useDark();
  watch(dark, (now) => { setup.dark.value = now; }, { immediate: true });
  const actions = new TaskActions(host);
  const names = new ActorNames(host, host.user);
  const now = ref(Date.now());
  const version = ref(0);
  const prompt = shallowRef<Prompt | undefined>(undefined);
  const changed = () => { version.value += 1; now.value = Date.now(); };
  // live reads: none while the person is in the middle of something, one owed read once they are done
  let holds = 0;
  let owed = false;
  const busy = () => holds > 0 || prompt.value !== undefined || actions.phase.value !== 'idle';
  const tick = () => { if (busy()) { owed = true; return; } owed = false; changed(); };
  const settle = () => { if (owed && !busy()) { tick(); } };
  host.live(tick, LIVE_EVERY);
  watch([prompt, actions.phase], settle);
  const hold = () => {
    holds += 1;
    let released = false;
    return () => { if (released) { return; } released = true; holds -= 1; settle(); };
  };
  const ask = (title: string, label: string, required: boolean) => new Promise<string | undefined>((resolve) => {
    prompt.value = { title, label, required, answer: (text) => { prompt.value = undefined; resolve(text); } };
  });
  const context: TasksContext = {
    host, setup, actions, names, me: host.user.id, now, version, prompt, ask, changed, hold,
    openTask: openTask ?? ((id) => { host.go({ page: 'task', path: [id] }); }),
    async move(task, to) {
      const move = moveFor(task.state, to, setup.statesOf(task.type));
      if ('problem' in move) { host.notify.error(`"${task.name}" can't move there`, move.problem); return false; }
      let words: string | undefined;
      if (move.ask !== undefined) {
        words = await ask(move.ask === 'reason' ? `Why did "${task.name}" fail?` : `Cancel "${task.name}"?`, move.ask === 'reason' ? 'What went wrong' : 'Why (optional)', move.ask === 'reason');
        if (words === undefined) { return false; }
      }
      const outcome = await actions.run(move.fn, moveArgs(move, task.id, words), `${task.name}: ${setup.stateLabel(to).toLowerCase()}`);
      changed();
      return outcome.ok;
    },
    async claim(task) {
      const outcome = await actions.run('tasks/claim', { task: task.id }, `Claimed ${task.name}`);
      changed();
      return outcome.ok;
    },
    async assign(task, assignee) {
      const outcome = await actions.run('tasks/update', { tasks: [assignee === undefined ? { id: task.id, clear: ['assignee'] } : { id: task.id, assignee }] }, assignee === undefined ? `Unassigned ${task.name}` : `Assigned ${task.name}`);
      changed();
      return outcome.ok;
    },
  };
  provide(TASKS, context);
  const instance = getCurrentInstance();
  if (instance !== null) { OWN.set(instance, context); }
  void setup.load();
  return context;
}

/** The page's context; throws outside a tasks page. */
export function useTasks(): TasksContext {
  const instance = getCurrentInstance();
  const context = (instance === null ? undefined : OWN.get(instance)) ?? inject(TASKS);
  if (context === undefined) { throw new Error('a tasks page part needs the page\'s context (provideTasks)'); }
  return context;
}
