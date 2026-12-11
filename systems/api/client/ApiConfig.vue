<script setup lang="ts">
/**
 * The api system's config page, drawn with the SDK's config kit. The web APIs api calls are its services, kept on the
 * API services page: this page lists them at a glance (how each signs in, whether everyone sees it), checks that each
 * answers from this machine, and links to where they are added and edited. Its own settings are how many redirects a
 * request follows and, under Advanced, how far an api fn's programs may go; each empty field keeps the machine's,
 * which api is asked for and shown. A first run with no services says where to start.
 */
import type { ConfigViewOf } from '@fnloom/sdk';
import { ConfigAdvanced, ConfigCheck, ConfigNumber, ConfigPage, ConfigSection, ConfigStart } from '@fnloom/sdk/client-ui';
import { problemAt, problemsByPath, useConfigParts, type CheckOutcome, type ConfigProblems } from '@fnloom/sdk/client-ui/state';
import { computed, onMounted, ref, watch } from 'vue';
import type { api, ServiceSummaryValue } from '../shared/index.ts';
import {
  apiProblems, EMPTY_CONFIG, SERVICES_PAGE, serviceOutcome, signInWords, USUAL_DEFAULTS, withLimits, withRedirects, type ApiConfigValue, type MachineDefaults,
} from './config.ts';

const props = defineProps<ConfigViewOf<typeof api>>();
const { Badge, Banner, Icon } = useConfigParts();

const config = computed((): ApiConfigValue => props.config ?? EMPTY_CONFIG);

// ── problems: ours in words; a field shows the config type's where we say nothing ──
const typed = ref<ConfigProblems>({});
watch(config, async (value) => { typed.value = problemsByPath(await props.validate(value)); }, { immediate: true });
const own = computed(() => apiProblems(config.value));
const at = (path: string): string => problemAt(own.value, path) || problemAt(typed.value, path);

// ── what api answers: the machine's limits, and the services ──
const machine = ref<MachineDefaults>(USUAL_DEFAULTS);
const services = ref<readonly ServiceSummaryValue[] | undefined>();
const more = ref(false);
const unreachable = ref('');
onMounted(async () => {
  const [defaults, listed] = await Promise.allSettled([props.system.send.request_defaults({}).result, props.system.send.services({}).result]);
  if (defaults.status === 'fulfilled') { machine.value = defaults.value; }
  if (listed.status === 'fulfilled') { services.value = listed.value.items; more.value = listed.value.more; }
  else { unreachable.value = listed.reason instanceof Error ? listed.reason.message : 'api didn’t answer.'; }
  // a first run's empty config is already valid: hand it to the page, so Save keeps it
  if (props.config === undefined) { props.change(EMPTY_CONFIG); }
});
const none = computed(() => services.value !== undefined && services.value.length === 0);
const check = (name: string) => async (): Promise<CheckOutcome> => serviceOutcome(await props.system.send.check_service({ name }).result);

// ── settings ──
const redirects = computed({ get: () => config.value.maxRedirects, set: (value: number | undefined) => { props.change(withRedirects(config.value, value)); } });
function limits(patch: Partial<NonNullable<ApiConfigValue['limits']>>): void {
  props.change(withLimits(config.value, patch));
}
const advancedOpen = ref(config.value.limits !== undefined);
</script>

<template>
  <ConfigPage :problems="own" testid="api-config">
    <ConfigStart
      v-if="none" title="Start here: add the web APIs fnloom may call" icon="globe"
      body="Each web API is a service: its address, and how people sign in to it. The chat writes requests to a service as fns people run again."
      :steps="['Add a service on the API services page: its address, and whether it needs a key or token.', 'Each person connects their own key on API sign-ins, or an admin shares one for everyone.', 'Come back here to check that it answers.']"
    >
      <a class="go primary" :href="`${SERVICES_PAGE}?add=1`" data-testid="api-open-services"><component :is="Icon" name="plus" :size="16" />Add a service</a>
    </ConfigStart>

    <ConfigSection title="Services" about="The web APIs api fns are sent to. Their keys are never kept here: each is a sign-in, a person’s own or shared." icon="globe" testid="api-services">
      <template #status><component :is="Badge" v-if="services !== undefined" tone="neutral">{{ services.length }}{{ more ? '+' : '' }} {{ services.length === 1 ? 'service' : 'services' }}</component></template>
      <component :is="Banner" v-if="unreachable !== ''" tone="warn" data-testid="api-services-offline">The services couldn’t be listed: {{ unreachable }}</component>
      <p v-else-if="services === undefined" class="note">Asking api for its services…</p>
      <p v-else-if="none" class="note">No services yet.</p>
      <ul v-else class="services" data-testid="api-service-list">
        <li v-for="service in services" :key="service.name" class="service" :data-service="service.name">
          <div class="top">
            <strong class="label">{{ service.label }}</strong>
            <component :is="Badge" tone="neutral">{{ signInWords(service) }}</component>
            <component :is="Badge" v-if="!service.shared" tone="warn">Only its maker sees it</component>
            <component :is="Badge" v-if="service.allowPrivate" tone="accent">Reaches your network</component>
          </div>
          <span class="url">{{ service.baseUrl }}</span>
          <ConfigCheck :run="check(service.name)" label="Check it answers" :testid="`api-check-${service.name}`" />
        </li>
      </ul>
      <div class="links"><a class="go" :href="SERVICES_PAGE" data-testid="api-manage-services"><component :is="Icon" name="external" :size="16" />{{ none ? 'Open API services' : 'Add or edit services' }}</a></div>
    </ConfigSection>

    <ConfigSection title="Requests" about="How a request to a service is sent." icon="link" testid="api-requests">
      <ConfigNumber
        v-model="redirects" label="Redirects a GET follows" help="Each stays under its service’s address. 0 follows none." suffix="redirects"
        :fallback="machine.maxRedirects" :min="0" :max="20" :problem="at('maxRedirects')" testid="api-redirects"
      />
    </ConfigSection>

    <ConfigAdvanced v-model:open="advancedOpen" summary="How far an api fn’s request and output programs may go." testid="api-advanced">
      <ConfigNumber
        :model-value="config.limits?.timeout" label="A program run may take" help="Fn calls included; the request has its service’s own time limit." kind="duration"
        :fallback="machine.timeout" :min="100" :problem="at('limits.timeout')" testid="api-timeout" @update:model-value="limits({ timeout: $event })"
      />
      <ConfigNumber
        :model-value="config.limits?.maxCalls" label="Fn calls in one run" help="0 lets it call no fn." suffix="calls"
        :fallback="machine.maxCalls" :min="0" :problem="at('limits.maxCalls')" testid="api-max-calls" @update:model-value="limits({ maxCalls: $event })"
      />
    </ConfigAdvanced>
  </ConfigPage>
</template>

<style scoped>
.note { margin: 0; color: var(--text-dim); font-size: var(--text-sm); }
.services { display: grid; gap: var(--space-3); margin: 0; padding: 0; list-style: none; }
.service { display: grid; gap: var(--space-2); padding: var(--space-3); border: 1px solid var(--border); border-radius: var(--radius); background: var(--surface); min-width: 0; }
.top { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); }
.label { font-weight: var(--weight-medium); }
.url { font-family: var(--mono); font-size: var(--text-sm); color: var(--text-dim); overflow-wrap: anywhere; }
.links { display: flex; }
.go { display: inline-flex; align-items: center; gap: var(--space-1); justify-self: start; width: fit-content; padding: var(--space-2) var(--space-3); border: 1px solid var(--border); border-radius: var(--radius); color: var(--text); font-weight: var(--weight-medium); text-decoration: none; }
.go:hover { border-color: var(--border-strong); }
.go.primary { border-color: var(--accent); background: var(--accent); color: var(--on-accent); }
</style>
