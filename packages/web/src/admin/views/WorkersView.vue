<script setup lang="ts">
/**
 * Admin › Workers: the hub's heavy work (converting files people add, the pictures of scanned PDF pages, packing
 * system zips, hashing big files, cutting big texts into sections) runs in worker processes, so one big file never
 * holds every chat. The launcher keeps some beside the hub; other machines can join as remote workers with a join
 * token made here. The page has the switch, the workers connected now, each pool's queue (with pausing), the tasks that
 * failed for good (with trying again), the join tokens, and how responsive the hub has been. It reloads every few
 * seconds while open.
 */
import type { JoinedWorkerView, WorkerDeadLetter, WorkerPoolView, WorkerTokenMade, WorkerTokenView, WorkerView } from '@fnloom/core';
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import AppPage from '../../app/AppPage.vue';
import { useStores } from '../../state/stores.ts';
import { UiBadge, UiBanner, UiButton, UiCodeBlock, UiDialog, UiInput, UiSwitch, fullTime, relativeTime, type Tone } from '../../ui/index.ts';
import { useNow } from '../../ui/now.ts';
import LoadState from '../components/LoadState.vue';

const { admin, toasts } = useStores();
const store = admin.workers;
const view = computed(() => store.view.value.value);
const now = useNow(5_000);
const RELOAD = 4_000;
let timer: ReturnType<typeof setInterval> | undefined;

onMounted(() => {
  void store.load(view.value !== undefined);
  timer = setInterval(() => { void store.load(true); }, RELOAD);
});
onBeforeUnmount(() => { clearInterval(timer); });

const enabled = computed(() => view.value?.value.enabled === true);
const off = computed(() => view.value?.mode === 'off');
const local = computed(() => view.value?.workers.filter((worker) => worker.placement === 'local').length ?? 0);

async function setEnabled(on: boolean): Promise<void> {
  const result = await store.save({ ...view.value?.value, enabled: on });
  if (result.ok) { toasts.ok(on ? 'Heavy work goes to workers' : 'The hub does heavy work itself; the workers on this machine stop'); }
}

const STATE: Record<WorkerView['state'], { readonly words: string; readonly tone: Tone }> = {
  idle: { words: 'Waiting', tone: 'neutral' },
  busy: { words: 'Working', tone: 'accent' },
  stopping: { words: 'Stopping a task', tone: 'warn' },
  draining: { words: 'Finishing up', tone: 'warn' },
  parked: { words: 'Ending (switched off)', tone: 'neutral' },
};

/** Milliseconds as people read them. */
function ms(value: number): string {
  if (value >= 60_000) { return `${Math.round(value / 60_000)} min`; }
  return value >= 1_000 ? `${(value / 1_000).toFixed(1)} s` : `${Math.round(value)} ms`;
}

/** How the hub has been, in a word: a delay people feel is 100 ms and up. */
const health = computed<{ readonly words: string; readonly tone: Tone } | undefined>(() => {
  const loop = view.value?.loop;
  if (loop === undefined) { return undefined; }
  if (loop.minute.max >= 1_000) { return { words: 'Stalled in the last minute', tone: 'danger' }; }
  if (loop.minute.p99 >= 100) { return { words: 'Slow at times', tone: 'warn' }; }
  return { words: 'Responsive', tone: 'ok' };
});

async function setPaused(pool: WorkerPoolView, paused: boolean): Promise<void> {
  const result = await store.pause(pool.name, paused);
  if (result.ok) { toasts.ok(paused ? `The ${pool.name} pool is paused: its tasks wait` : `The ${pool.name} pool runs again`); }
}

async function retry(dead: WorkerDeadLetter): Promise<void> {
  const result = await store.retry(dead.id);
  if (result.ok) { toasts.ok('Queued to try again'); }
}

async function drop(dead: WorkerDeadLetter): Promise<void> {
  const result = await store.drop(dead.id);
  if (result.ok) { toasts.ok('Dropped'); }
}

// ─── GPU models ──────────────────────────────────────────────────────────────

const gpu = ref({ models: '', minutes: '', fallback: '' });
watch(() => view.value?.value.gpu, (value) => {
  gpu.value = { models: (value?.models ?? []).join(', '), minutes: value?.waitMs === undefined ? '' : String(Math.round(value.waitMs / 60_000)), fallback: value?.fallback ?? '' };
}, { immediate: true });

async function saveGpu(): Promise<void> {
  const current = view.value?.value;
  if (current === undefined) { return; }
  const models = gpu.value.models.split(',').map((one) => one.trim()).filter((one) => one !== '');
  const minutes = Number(gpu.value.minutes);
  const fallback = gpu.value.fallback.trim();
  const result = await store.save({
    ...current,
    gpu: { models, ...(Number.isFinite(minutes) && minutes > 0 ? { waitMs: Math.round(minutes * 60_000) } : {}), ...(fallback === '' ? {} : { fallback }) },
  });
  if (result.ok) { toasts.ok('GPU models saved'); }
}

// ─── Systems' extra copies ───────────────────────────────────────────────────

const replicaDraft = ref({ system: '', count: '2' });

async function setReplicas(system: string, instance: string | undefined, count: number): Promise<void> {
  const result = await store.replicas(system, instance, count);
  if (result.ok) { toasts.ok(count === 0 ? `${system}'s copies removed` : `${system} keeps ${count} ${count === 1 ? 'copy' : 'copies'}`); }
}

async function saveReplicas(): Promise<void> {
  const count = Math.max(0, Math.min(16, Math.round(Number(replicaDraft.value.count) || 0)));
  await setReplicas(replicaDraft.value.system.trim(), undefined, count);
}

// ─── Compute prices ──────────────────────────────────────────────────────────

const compute = ref({ cpuHour: '', gpuHour: '' });
watch(() => view.value?.value.compute, (value) => {
  compute.value = { cpuHour: value?.cpuHour === undefined ? '' : String(value.cpuHour), gpuHour: value?.gpuHour === undefined ? '' : String(value.gpuHour) };
}, { immediate: true });

/** A price typed in: a number of dollars, or nothing. */
function price(text: string): number | undefined {
  const value = Number(text);
  return text.trim() === '' || !Number.isFinite(value) || value < 0 ? undefined : value;
}

async function saveCompute(): Promise<void> {
  const current = view.value?.value;
  if (current === undefined) { return; }
  const cpuHour = price(compute.value.cpuHour);
  const gpuHour = price(compute.value.gpuHour);
  const result = await store.save({ ...current, compute: { ...(cpuHour === undefined ? {} : { cpuHour }), ...(gpuHour === undefined ? {} : { gpuHour }) } });
  if (result.ok) { toasts.ok('Compute prices saved'); }
}

// ─── Remote workers: join tokens ─────────────────────────────────────────────

const adding = ref(false);
const draft = ref({ name: '', pool: 'cpu', reusable: false });
const made = ref<WorkerTokenMade | undefined>(undefined);

function startAdding(): void {
  draft.value = { name: '', pool: 'cpu', reusable: false };
  made.value = undefined;
  adding.value = true;
}

async function addToken(): Promise<void> {
  const result = await store.addToken({ name: draft.value.name.trim(), pool: draft.value.pool.trim() || 'cpu', reusable: draft.value.reusable });
  if (result.ok) { made.value = result.value; }
}

async function revoke(token: WorkerTokenView): Promise<void> {
  const result = await store.revokeToken(token.id);
  if (result.ok) { toasts.ok(`Revoked ${token.name}`); }
}

async function removeRemote(worker: JoinedWorkerView): Promise<void> {
  const result = await store.removeRemote(worker.id);
  if (result.ok) { toasts.ok(`Removed ${worker.name}`); }
}

/** What a token is for, in words. */
function tokenWords(token: WorkerTokenView): string {
  if (token.revokedAt !== undefined) { return 'Revoked'; }
  const joined = !token.reusable && token.usedAt !== undefined;
  if (token.expiresAt !== undefined && !joined && token.expiresAt <= now.value) { return token.reusable ? 'Any number of machines, expired' : 'One machine, expired before it joined'; }
  const until = token.expiresAt === undefined || joined ? '' : `, can be joined with until ${fullTime(token.expiresAt)}`;
  if (token.reusable) { return `Any number of machines${until}`; }
  return token.usedAt === undefined ? `One machine, not joined yet${until}` : 'One machine, joined';
}
</script>

<template>
  <AppPage title="Workers" description="Converting files people add, reading scanned pages and packing systems run in worker processes, here or on other machines, so one big file never holds everyone else.">
    <LoadState
      :loading="store.view.loading.value" :problem="store.view.problem.value" :ready="view !== undefined" :empty="false" @retry="store.load()"
    >
      <template v-if="view !== undefined">
        <section class="card" data-testid="workers-switch">
          <UiSwitch
            :model-value="enabled" :disabled="store.saving.busy.value || off" label="Hand heavy work to workers"
            description="On: workers do the hub's heavy work, and the hub does it itself whenever no worker answers. Off: the hub does it all itself, as before, and the workers on this machine stop."
            data-testid="workers-enabled" @update:model-value="setEnabled"
          />
          <UiBanner v-if="off" tone="neutral" data-testid="workers-off">
            This hub was started with FNLOOM_WORKERS=off, so it has no workers and does all its work itself.
          </UiBanner>
        </section>

        <section class="card" aria-labelledby="workers-loop" data-testid="workers-loop">
          <header class="head">
            <h2 id="workers-loop" class="title">How responsive the hub is</h2>
            <UiBadge v-if="health !== undefined" :tone="health.tone" dot>{{ health.words }}</UiBadge>
          </header>
          <p class="note">While something holds the hub's event loop, every chat, page and socket waits for it. The delay is how late the loop ran its work.</p>
          <dl class="facts">
            <div><dt>Last minute</dt><dd>typical {{ ms(view.loop.minute.p50) }}, 99% under {{ ms(view.loop.minute.p99) }}, longest {{ ms(view.loop.minute.max) }}</dd></div>
            <div><dt>Last hour</dt><dd>typical {{ ms(view.loop.hour.p50) }}, 99% under {{ ms(view.loop.hour.p99) }}, longest {{ ms(view.loop.hour.max) }}</dd></div>
          </dl>
          <h3 class="subtitle">Held for over {{ ms(view.loop.threshold) }}</h3>
          <ul v-if="view.loop.held.length > 0" class="rows" data-testid="workers-held">
            <li v-for="hold in view.loop.held" :key="hold.at" class="row">
              <span class="what">{{ hold.during.length > 0 ? hold.during.join(', ') : 'Something the hub doesn’t name' }}</span>
              <strong>{{ ms(hold.ms) }}</strong>
              <time :title="fullTime(hold.at)">{{ relativeTime(hold.at, now) }}</time>
            </li>
          </ul>
          <p v-else class="note">Nothing has held the hub that long recently.</p>
        </section>

        <section class="card" aria-labelledby="workers-list" data-testid="workers-list">
          <header class="head">
            <h2 id="workers-list" class="title">Workers</h2>
            <UiBadge>{{ local }} of {{ view.local }} connected on this machine</UiBadge>
          </header>
          <ul v-if="view.workers.length > 0" class="rows">
            <li v-for="worker in view.workers" :key="`${worker.id}-${worker.pid}`" class="row" :data-testid="`worker-${worker.id}`">
              <span class="what">
                <strong>{{ worker.name ?? worker.id }}</strong>
                <span class="dim">{{ worker.placement === 'local' ? `on this machine, process ${worker.pid}` : `remote${worker.host === undefined ? '' : ` on ${worker.host}`}${worker.address === undefined ? '' : ` (${worker.address})`}` }}</span>
              </span>
              <UiBadge :tone="STATE[worker.state].tone" dot :live="worker.state === 'busy'">{{ STATE[worker.state].words }}{{ worker.task === undefined ? '' : `: ${worker.task}` }}</UiBadge>
              <UiBadge v-if="worker.sandboxed === true" tone="ok" title="It reads only fnloom’s code and the files its tasks name, writes nothing else, and starts no programs.">Limited access</UiBadge>
              <UiBadge
                v-else tone="warn" :data-testid="`worker-${worker.id}-full-access`"
                title="It runs without Node’s permission model, so it can read and write whatever its user can. A worker is limited on Node 22.18 or later, unless it was started in watch mode, on a pinned runtime, or with FNLOOM_WORKER_SANDBOX=off."
              >
                Full access
              </UiBadge>
              <UiBadge v-if="worker.slots > 1">{{ worker.running }} of {{ worker.slots }} at once</UiBadge>
              <UiBadge v-for="pool in worker.pools.filter((one) => one !== 'cpu')" :key="pool" tone="accent">{{ pool }}</UiBadge>
              <UiBadge v-if="!worker.current" tone="warn">Runs {{ worker.version }}; gets no work until it is updated</UiBadge>
              <span class="dim">{{ worker.done }} done, {{ worker.failed }} failed, {{ worker.memoryMb }} MB</span>
            </li>
          </ul>
          <p v-else class="note">{{ off ? 'No workers: this hub does its work itself.' : enabled ? 'No worker is connected now. The launcher starts them with the hub; until one connects, the hub does the work itself.' : 'Switched off: the hub does its work itself.' }}</p>
        </section>

        <section class="card" aria-labelledby="workers-pools" data-testid="workers-pools">
          <h2 id="workers-pools" class="title">Pools</h2>
          <p class="note">Each pool has its own queue. Pausing one keeps its tasks waiting (someone waiting on one has it done by the hub instead); nothing is lost.</p>
          <ul class="rows">
            <li v-for="pool in view.pools" :key="pool.name" class="row" :data-testid="`pool-${pool.name}`">
              <span class="what"><strong>{{ pool.name }}</strong> <span class="dim">{{ pool.name === 'cpu' ? 'the hub’s own heavy work' : '' }}</span></span>
              <UiBadge v-if="pool.paused" tone="warn" dot>Paused</UiBadge>
              <span class="dim">{{ pool.queued }} waiting{{ pool.queued > 0 ? `, the oldest for ${ms(pool.oldestWaitMs)}` : '' }}; {{ pool.inFlight }} running; {{ pool.workers }} workers, {{ pool.used }} of {{ pool.slots }} busy</span>
              <UiButton
                size="sm" variant="ghost" :loading="store.saving.busy.value" :data-testid="`pool-${pool.name}-pause`"
                @click="setPaused(pool, !pool.paused)"
              >
                {{ pool.paused ? 'Run again' : 'Pause' }}
              </UiButton>
            </li>
          </ul>
        </section>

        <section class="card" aria-labelledby="workers-dead" data-testid="workers-dead">
          <h2 id="workers-dead" class="title">Failed for good</h2>
          <ul v-if="view.dead.length > 0" class="rows">
            <li v-for="dead in view.dead" :key="dead.id" class="row" :data-testid="`dead-${dead.id}`">
              <span class="what">
                <strong>{{ dead.label ?? dead.task }}</strong> <span class="dim">{{ dead.label === undefined ? '' : dead.task }}, tried {{ dead.attempts }} {{ dead.attempts === 1 ? 'time' : 'times' }}</span>
                <span class="error">{{ dead.error }}</span>
              </span>
              <time :title="fullTime(dead.at)">{{ relativeTime(dead.at, now) }}</time>
              <UiButton
                size="sm" variant="ghost" :disabled="!dead.retryable" :title="dead.retryable ? '' : 'Its file was only in the memory of the hub that asked; it can’t be tried again'"
                :data-testid="`dead-${dead.id}-retry`" @click="retry(dead)"
              >
                Try again
              </UiButton>
              <UiButton size="sm" variant="ghost" :data-testid="`dead-${dead.id}-drop`" @click="drop(dead)">Drop</UiButton>
            </li>
          </ul>
          <p v-else class="note">Nothing has failed for good. A task is tried again on another worker before it lands here.</p>
        </section>

        <section class="card" aria-labelledby="workers-remote" data-testid="workers-remote">
          <header class="head">
            <h2 id="workers-remote" class="title">Other machines</h2>
            <UiButton v-if="view.remote.on" size="sm" variant="primary" icon="plus" data-testid="workers-add-token" @click="startAdding">Add a worker</UiButton>
          </header>
          <p v-if="view.remote.on" class="note">Another machine (a desktop with a GPU, a spare box) can do this hub's heavy work. Make a join token here and run the command it comes with on that machine.</p>
          <UiBanner v-else tone="neutral" data-testid="workers-remote-off">This hub takes no remote workers (FNLOOM_WORKERS_REMOTE=off, or FNLOOM_WORKERS=off).</UiBanner>
          <ul v-if="view.remote.workers.length > 0" class="rows" data-testid="workers-joined">
            <li v-for="worker in view.remote.workers" :key="worker.id" class="row" :data-testid="`joined-${worker.id}`">
              <span class="what"><strong>{{ worker.name }}</strong> <span class="dim">{{ worker.pool }} pool, key {{ worker.fingerprint }}, joined {{ relativeTime(worker.joinedAt, now) }}</span></span>
              <UiBadge v-if="worker.revokedAt !== undefined" tone="neutral">Removed</UiBadge>
              <UiBadge v-else :tone="worker.connected ? 'ok' : 'neutral'" dot>{{ worker.connected ? 'Connected' : 'Not connected' }}</UiBadge>
              <UiButton v-if="worker.revokedAt === undefined" size="sm" variant="ghost" :data-testid="`joined-${worker.id}-remove`" @click="removeRemote(worker)">Remove</UiButton>
            </li>
          </ul>
          <h3 v-if="view.remote.tokens.length > 0" class="subtitle">Join tokens</h3>
          <ul v-if="view.remote.tokens.length > 0" class="rows" data-testid="workers-tokens">
            <li v-for="token in view.remote.tokens" :key="token.id" class="row" :data-testid="`token-${token.id}`">
              <span class="what"><strong>{{ token.name }}</strong> <span class="dim">{{ token.pool }} pool, {{ tokenWords(token) }}</span></span>
              <UiButton v-if="token.revokedAt === undefined" size="sm" variant="ghost" :data-testid="`token-${token.id}-revoke`" @click="revoke(token)">Revoke</UiButton>
            </li>
          </ul>
        </section>

        <section class="card" aria-labelledby="workers-gpu" data-testid="workers-gpu">
          <h2 id="workers-gpu" class="title">GPU models</h2>
          <p class="note">Models served by GPU workers that start and stop as needed. While none is running, a call waits and says "Starting a GPU worker, usually 2–5 minutes", up to the limit; then calls someone is waiting on use the fallback model, if you set one and the model policy allows it. Background work just waits.</p>
          <div class="form">
            <UiInput v-model="gpu.models" label="Models" placeholder="ollama/qwen3:32b, vllm/llama-4" hint="provider/model, separated by commas." data-testid="workers-gpu-models" />
            <UiInput v-model="gpu.minutes" type="number" label="Longest wait (minutes)" placeholder="5" data-testid="workers-gpu-minutes" />
            <UiInput v-model="gpu.fallback" label="Fallback model" placeholder="None" hint="provider/model; empty: calls keep waiting their turn instead." data-testid="workers-gpu-fallback" />
          </div>
          <div><UiButton size="sm" variant="primary" :loading="store.saving.busy.value" data-testid="workers-gpu-save" @click="saveGpu">Save GPU models</UiButton></div>
        </section>

        <section class="card" aria-labelledby="workers-replicas" data-testid="workers-replicas">
          <h2 id="workers-replicas" class="title">Extra copies of systems</h2>
          <p class="note">An installed system's heavy calls (drawing pages, taking pictures of web pages, rendering documents) can spread over extra copies the hub runs beside it. Each copy serves only those calls, with the system's settings.</p>
          <ul v-if="view.replicas.length > 0" class="rows">
            <li v-for="one in view.replicas" :key="`${one.system}/${one.instance}`" class="row" :data-testid="`replicas-${one.system}`">
              <span class="what"><strong>{{ one.system }}</strong> <span class="dim">{{ one.instance === 'main' ? '' : one.instance }}</span></span>
              <span class="dim">{{ one.count }} {{ one.count === 1 ? 'copy' : 'copies' }}</span>
              <UiButton size="sm" variant="ghost" :data-testid="`replicas-${one.system}-remove`" @click="setReplicas(one.system, one.instance, 0)">Remove</UiButton>
            </li>
          </ul>
          <div class="form">
            <UiInput v-model="replicaDraft.system" label="System" placeholder="web" data-testid="workers-replicas-system" />
            <UiInput v-model="replicaDraft.count" type="number" label="Copies" placeholder="2" data-testid="workers-replicas-count" />
          </div>
          <div><UiButton size="sm" variant="primary" :disabled="replicaDraft.system.trim() === ''" :loading="store.saving.busy.value" data-testid="workers-replicas-save" @click="saveReplicas">Keep copies</UiButton></div>
        </section>

        <section class="card" aria-labelledby="workers-compute" data-testid="workers-compute">
          <h2 id="workers-compute" class="title">What compute costs</h2>
          <p class="note">Set a price and each task workers do for someone counts as spend, like model calls: budgets limit it, and Activity shows it. CPU work is priced by the processor time it used, GPU work (pools named gpu) by how long it ran. Empty: compute is free and not counted.</p>
          <div class="form">
            <UiInput v-model="compute.cpuHour" type="number" label="Per CPU hour ($)" placeholder="Not counted" data-testid="workers-compute-cpu" />
            <UiInput v-model="compute.gpuHour" type="number" label="Per GPU hour ($)" placeholder="Not counted" data-testid="workers-compute-gpu" />
          </div>
          <div><UiButton size="sm" variant="primary" :loading="store.saving.busy.value" data-testid="workers-compute-save" @click="saveCompute">Save prices</UiButton></div>
        </section>

        <section class="card" aria-labelledby="workers-queue" data-testid="workers-queue">
          <h2 id="workers-queue" class="title">Work</h2>
          <dl class="facts">
            <div><dt>Waiting</dt><dd>{{ view.tasks.queued }}</dd></div>
            <div><dt>Running now</dt><dd>{{ view.tasks.running }}</dd></div>
            <div><dt>Done by workers</dt><dd>{{ view.tasks.onWorkers }}</dd></div>
            <div><dt>Done by the hub</dt><dd>{{ view.tasks.inHub }}</dd></div>
            <div><dt>Tried again</dt><dd>{{ view.tasks.retried }}</dd></div>
            <div><dt>Carried on after a restart</dt><dd>{{ view.tasks.resumed }}</dd></div>
            <div><dt>Failed</dt><dd>{{ view.tasks.failed }}</dd></div>
            <div><dt>Cancelled</dt><dd>{{ view.tasks.cancelled }}</dd></div>
            <div><dt>Late results refused</dt><dd>{{ view.tasks.refused }}</dd></div>
          </dl>
          <p class="note">Counted since the hub started.</p>
        </section>
      </template>
    </LoadState>

    <UiDialog v-model:open="adding" :title="made === undefined ? 'Add a worker' : 'Join token made'" description="A worker on another machine does this hub's heavy work. It can read only the inputs of the tasks it is given." width="560px">
      <div v-if="made === undefined" class="form" data-testid="workers-token-form">
        <UiInput v-model="draft.name" label="Name" placeholder="Desk GPU" required hint="Shown on this page for the workers that join with it." data-testid="workers-token-name" />
        <UiInput v-model="draft.pool" label="Pool" placeholder="cpu" hint="cpu: the hub's own heavy work. Another name keeps these workers for work sent to that pool." data-testid="workers-token-pool" />
        <UiSwitch v-model="draft.reusable" label="For many machines" description="Off: one machine joins with it once, and proves itself with a key it keeps from then on. On: any number of machines join with it (a cluster's workers); keep it secret, and revoke it to let them all go." data-testid="workers-token-reusable" />
      </div>
      <div v-else class="form" data-testid="workers-token-made">
        <UiBanner tone="warn">Copy it now: the token is shown only once.</UiBanner>
        <p class="note">On the other machine, run:</p>
        <UiCodeBlock :code="made.command" language="sh" wrap data-testid="workers-token-command" />
      </div>
      <template #footer>
        <UiButton v-if="made === undefined" variant="ghost" @click="adding = false">Cancel</UiButton>
        <UiButton v-if="made === undefined" variant="primary" :disabled="draft.name.trim() === ''" :loading="store.saving.busy.value" data-testid="workers-token-save" @click="addToken">Make token</UiButton>
        <UiButton v-else variant="primary" @click="adding = false">Done</UiButton>
      </template>
    </UiDialog>
  </AppPage>
</template>

<style scoped>
.card { display: grid; gap: var(--space-3); padding: var(--space-4); border: 1px solid var(--border); border-radius: var(--radius-lg); background: var(--surface); }
.head { display: flex; flex-wrap: wrap; gap: var(--space-2); align-items: center; justify-content: space-between; }
.title { margin: 0; font-size: var(--text-md); font-weight: var(--weight-strong); }
.subtitle { margin: 0; color: var(--text-dim); font-size: var(--text-sm); font-weight: var(--weight-strong); }
.note { margin: 0; color: var(--text-dim); font-size: var(--text-sm); }
.facts { display: grid; grid-template-columns: repeat(auto-fit, minmax(12rem, 1fr)); gap: var(--space-2) var(--space-4); margin: 0; }
.facts dt { color: var(--text-dim); font-size: var(--text-sm); }
.facts dd { margin: 0; overflow-wrap: anywhere; }
.rows { display: grid; gap: var(--space-2); margin: 0; padding: 0; list-style: none; }
.row { display: flex; flex-wrap: wrap; gap: var(--space-2); align-items: center; }
.what { display: grid; flex: 1 1 12rem; gap: var(--space-1); min-width: 0; overflow-wrap: anywhere; }
.dim { color: var(--text-dim); font-size: var(--text-sm); }
.error { color: var(--danger, var(--text-dim)); font-size: var(--text-sm); }
.form { display: grid; gap: var(--space-3); }
</style>
