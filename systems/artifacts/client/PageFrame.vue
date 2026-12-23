<script setup lang="ts">
/**
 * A page artifact (model-written HTML that may run scripts) shown as it runs: in a frame sandboxed to scripts only
 * (`allow-scripts` without `allow-same-origin`, so its origin is opaque: no access to the app's storage, cookies or
 * DOM, no navigating the app, no popups, forms, modals or downloads), with no network.
 *
 * The frame is the hub's sandbox page (`SANDBOX_PAGE_PATH`), whose response carries its own policy: HTML put straight
 * into a frame as `srcdoc` is held to the app's policy too, which lets no inline script run. The page goes to the
 * frame one way and once, in a message when the frame has first loaded, which the sandbox page writes over itself.
 * That is all that ever passes between them: this component never listens for `message` events, so a frame running
 * model-written scripts has nothing of the app to talk to (a postMessage takeover). Nothing is posted into whatever
 * the frame loads after that. A page that leaves (it reloads itself, or follows a link) is started again in a new
 * frame, or closed when it left at once, so the frame doesn't stay on something else. Reload draws it afresh.
 */
import { SANDBOX_PAGE_PATH } from '@fnloom/core';
import { APP_COMPONENTS } from '@fnloom/sdk';
import { computed, inject, ref, watch } from 'vue';
import { PAGE_CSP, PAGE_SANDBOX, sandboxedSrcdoc } from '../shared/sandbox.ts';
import { sandboxPageServed } from './sandbox-page.ts';

const props = withDefaults(defineProps<{ html: string; title?: string; compact?: boolean }>(), { title: 'Page', compact: false });

type Height = 's' | 'm' | 'l';
const HEIGHTS: ReadonlyArray<{ value: Height; label: string }> = [{ value: 's', label: 'Short' }, { value: 'm', label: 'Tall' }, { value: 'l', label: 'Screen' }];
/** A page that leaves its frame sooner than this after it started would only do it again: it is closed instead. */
const SETTLED = 2_000;

const parts = inject(APP_COMPONENTS, undefined);
const height = ref<Height>('m');
/** Bumped to start the page again: a new key mounts a new frame. */
const round = ref(0);
/** The page left its frame as soon as it started, so it was closed. */
const left = ref(false);
/** Whether the hub serves the sandbox page; undefined until known. An older hub's page is shown without its scripts. */
const served = ref<boolean | undefined>(undefined);
void sandboxPageServed().then((yes) => { served.value = yes; });
const page = computed(() => sandboxedSrcdoc(props.html));

function start(): void {
  left.value = false;
  round.value += 1;
}
watch(page, start);

/** The frame that is up, how often it has loaded, and when its page was sent. */
let current: { frame: HTMLIFrameElement; loads: number; sentAt: number } | undefined;

/** The frame's first load is the sandbox page, which gets the page; its second is the page itself; any later one left it. */
function loaded(event: Event): void {
  const frame = event.target;
  if (!(frame instanceof HTMLIFrameElement)) { return; }
  if (current?.frame !== frame) { current = { frame, loads: 0, sentAt: 0 }; }
  current.loads += 1;
  if (current.loads === 1) {
    current.sentAt = Date.now();
    // an opaque origin has no name to post to, so '*': what is in the frame now is the hub's own page
    frame.contentWindow?.postMessage(page.value, '*');
  } else if (current.loads > 2) {
    if (Date.now() - current.sentAt < SETTLED) { left.value = true; } else { start(); }
  }
}
</script>

<template>
  <div class="page-frame" :class="[`h-${compact ? 's' : height}`]" data-testid="page-frame">
    <div class="tools">
      <span class="note">{{ served === false ? 'Shown without its scripts: update fnloom to run it' : 'Runs sandboxed, with no network' }}</span>
      <span class="spacer" />
      <template v-if="!compact">
        <template v-if="parts">
          <component
            :is="parts.Button" v-for="choice in HEIGHTS" :key="choice.value" size="sm" :variant="height === choice.value ? 'secondary' : 'ghost'"
            :data-testid="`page-frame-height-${choice.value}`" @click="height = choice.value"
          >
            {{ choice.label }}
          </component>
        </template>
        <template v-else>
          <button v-for="choice in HEIGHTS" :key="choice.value" type="button" :aria-pressed="height === choice.value" :data-testid="`page-frame-height-${choice.value}`" @click="height = choice.value">{{ choice.label }}</button>
        </template>
      </template>
      <component :is="parts.Button" v-if="parts" size="sm" variant="ghost" icon="refresh" data-testid="page-frame-reload" @click="start">Reload</component>
      <button v-else type="button" data-testid="page-frame-reload" @click="start">Reload</button>
    </div>
    <p v-if="left" class="frame closed" data-testid="page-frame-left">This page tried to leave its frame, so it was closed. Reload starts it again.</p>
    <iframe
      v-else-if="served === true" :key="round" class="frame" :src="SANDBOX_PAGE_PATH" :sandbox="PAGE_SANDBOX" :csp="PAGE_CSP" allow="" referrerpolicy="no-referrer"
      loading="lazy" :title="title" data-testid="page-frame-iframe" @load="loaded"
    ></iframe>
    <iframe
      v-else-if="served === false" :key="`plain-${round}`" class="frame" :srcdoc="page" :sandbox="PAGE_SANDBOX" :csp="PAGE_CSP" allow="" referrerpolicy="no-referrer"
      loading="lazy" :title="title" data-testid="page-frame-iframe"
    ></iframe>
    <div v-else class="frame"></div>
  </div>
</template>

<style scoped>
.page-frame { display: grid; gap: var(--space-2); min-width: 0; }
.tools { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-1); }
.spacer { flex: 1; }
.note { color: var(--text-faint); font-size: var(--text-xs); }
.frame { width: 100%; border: 1px solid var(--border); border-radius: var(--radius-md); background: #fff; }
.closed { display: grid; place-items: center; margin: 0; padding: var(--space-4); box-sizing: border-box; background: var(--surface-2); color: var(--text-muted); font-size: var(--text-sm); text-align: center; }
.h-s .frame { height: 240px; }
.h-m .frame { height: min(60dvh, 640px); }
.h-l .frame { height: calc(100dvh - 160px); }
</style>
