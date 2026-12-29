<script setup lang="ts">
/**
 * The systems page: pairing requests waiting for an answer at the top (a notification's `?pairing=` lights one up),
 * then every system (searched, filtered and sorted by the hub, the query in the URL), those needing the admin first. Pairing tokens and installing a system open as dialogs.
 * On a phone the top is one row: the page's line goes, and the search bar is the compact one (Install, how many
 * systems, search, filter and sort icons, then Browse systems and Pairing token in a More menu, and the tour's ?).
 */
import type { AutoPairChoice, InstallSource, PairingRequest, StorePlacementInput, SystemName } from '@fnloom/core';
import type { PackageOptions } from '../state/packages.ts';
import { computed, onMounted, ref, shallowRef, watch } from 'vue';
import ListSearch from '../../components/query/ListSearch.vue';
import { hubListQuery, useListQuery } from '../../state/query.ts';
import { useRouter } from 'vue-router';
import AppPage from '../../app/AppPage.vue';
import { ROUTES, links } from '../../app/routes.ts';
import { useRouteQuery } from '../../app/url.ts';
import { useStores } from '../../state/stores.ts';
import { UiButton, UiEmpty, UiIconButton, UiMenu, useMediaQuery, type MenuItem } from '../../ui/index.ts';
import { COMPACT_QUERY } from '../../state/layout.ts';
import GuideHelp from '../../guide/components/GuideHelp.vue';
import { useNow } from '../../ui/now.ts';
import InstallDialog from '../components/InstallDialog.vue';
import LoadState from '../components/LoadState.vue';
import PairingCard from '../components/PairingCard.vue';
import SystemCard from '../components/SystemCard.vue';
import TokenDialog from '../components/TokenDialog.vue';
import { pendingPairings } from '../logic/systems.ts';
import type { PairingToken } from '../state/systems.ts';

const { admin, toasts } = useStores();
const systems = admin.systems;
const router = useRouter();
const now = useNow(1_000);
/** The half-minute clock for the system cards ("Seen 5m ago"): only the pairing codes count down each second. */
const later = useNow();
const query = useRouteQuery(ROUTES.systems);
const highlight = query.text('pairing');
const pending = computed(() => pendingPairings(systems.pairings.value.value ?? [], now.value));
const tokenOpen = ref(false);
const installOpen = ref(false);
const token = shallowRef<PairingToken | undefined>(undefined);

const phone = useMediaQuery(COMPACT_QUERY);
/** On a phone, what the header's buttons were, in the bar's More menu. */
const MORE: readonly MenuItem<'browse' | 'token'>[] = [{ value: 'browse', label: 'Browse systems', icon: 'search' }, { value: 'token', label: 'Pairing token', icon: 'key' }];
function more(action: 'browse' | 'token'): void {
  if (action === 'browse') { void router.push(links.marketplace()); } else { openToken(); }
}
const caption = computed(() => { const n = systems.sorted.value.length; return n === 1 ? '1 system' : `${n.toLocaleString()} systems`; });

const search = useListQuery('systems');
const filter = computed(() => hubListQuery(search.value));
const narrowed = computed(() => Object.keys(filter.value).some((key) => key !== 'sort'));
watch(filter, (value, before) => { if (JSON.stringify(value) !== JSON.stringify(before)) { void systems.search(value); } });
onMounted(() => { systems.query.value = filter.value; void systems.load(systems.list.value.value !== undefined); });

async function answer(pairing: PairingRequest, approve: boolean, autoPair?: AutoPairChoice, store?: StorePlacementInput): Promise<void> {
  const result = await systems.answerPairing(pairing.id, approve, autoPair, store);
  if (!result.ok) { toasts.error(result.problem); return; }
  toasts.ok(approve ? `${pairing.name} is paired` : `Rejected ${pairing.name}`);
  if (highlight.value === pairing.id) { highlight.value = ''; }
}

function openToken(): void {
  token.value = undefined;
  tokenOpen.value = true;
}

async function createToken(name: SystemName | undefined, expiresIn: number, autoPair: AutoPairChoice | undefined): Promise<void> {
  const result = await systems.createToken(name, expiresIn, autoPair);
  if (result.ok) { token.value = result.value; }
}

async function installZip(zip: File, options: PackageOptions): Promise<void> {
  const result = await admin.packages.installZip(zip, options);
  if (!result.ok) { return; }
  installOpen.value = false;
  toasts.ok(`Installing ${result.value.system}@${result.value.instance}`, 'It pairs and starts by itself.');
  void systems.load(true);
}

async function install(source: InstallSource, autoStart: boolean, store: StorePlacementInput | undefined): Promise<void> {
  const result = await systems.installSystem(source, autoStart, undefined, store);
  if (!result.ok) { return; }
  installOpen.value = false;
  toasts.ok(`Installing ${result.value.name}`);
  await router.push(links.system(result.value.name));
}
</script>

<template>
  <AppPage title="Systems" :guide="phone ? undefined : 'systems'" :description="phone ? '' : 'What your hub is connected to, and what each one adds.'">
    <template v-if="!phone" #actions>
      <UiButton icon="search" data-testid="browse-systems" @click="router.push(links.marketplace())">Browse systems</UiButton>
      <UiButton icon="key" data-testid="open-token" @click="openToken">Pairing token</UiButton>
      <UiButton variant="primary" icon="plus" data-testid="open-install" @click="installOpen = true">Install</UiButton>
    </template>

    <section v-if="pending.length > 0" class="pairings" aria-labelledby="pairings-title">
      <h2 id="pairings-title" class="section-title">Waiting to pair <span class="count">{{ pending.length }}</span></h2>
      <div class="pairing-grid">
        <PairingCard
          v-for="pairing in pending" :key="pairing.id" :pairing="pairing" :now="now" :busy="systems.answering.value.has(pairing.id)"
          :highlight="highlight === pairing.id" @approve="(autoPair, store) => answer(pairing, true, autoPair, store)" @reject="answer(pairing, false)"
        />
      </div>
    </section>

    <ListSearch v-if="phone" v-model="search" list="systems" label="systems" compact :placeholder="caption">
      <template #before><UiButton variant="primary" icon="plus" aria-label="Install a system" title="Install a system" data-testid="open-install" @click="installOpen = true" /></template>
      <UiMenu :items="MORE" label="More" @select="more">
        <template #opener="{ toggle, attrs }"><UiIconButton icon="more" label="More" v-bind="attrs" data-testid="systems-more" @click="toggle" /></template>
      </UiMenu>
      <GuideHelp tour="systems" />
    </ListSearch>
    <ListSearch v-else v-model="search" list="systems" label="systems" :count="systems.sorted.value.length" />
    <LoadState
      :loading="systems.list.loading.value" :problem="systems.list.problem.value" :ready="systems.list.value.value !== undefined"
      :empty="systems.sorted.value.length === 0" :lines="6" @retry="systems.load()"
    >
      <template #empty>
        <UiEmpty v-if="narrowed" icon="search" title="No systems match" body="Try a wider filter." />
        <UiEmpty v-else icon="server" title="No systems yet" body="Start a system and approve its pairing here, or install one for the hub to run.">
          <template #actions><UiButton variant="primary" icon="plus" @click="installOpen = true">Install a system</UiButton></template>
        </UiEmpty>
      </template>
      <ul class="systems" data-testid="systems">
        <li v-for="system in systems.sorted.value" :key="system.name">
          <SystemCard :system="system" :now="later" :to="links.system(system.name)" :review="links.review(system.name)" />
        </li>
      </ul>
    </LoadState>

    <TokenDialog v-model:open="tokenOpen" :busy="systems.token.busy.value" :problem="systems.token.problem.value" :token="token" :now="now" @create="createToken" />
    <InstallDialog
      v-model:open="installOpen" :busy="systems.install.busy.value || admin.packages.install.busy.value" :problem="systems.install.problem.value || admin.packages.install.problem.value"
      :progress="admin.packages.progress.value" @install="install" @install-zip="installZip"
    />
  </AppPage>
</template>

<style scoped>
.pairings { display: grid; gap: var(--space-3); }
.section-title { display: flex; align-items: center; gap: var(--space-2); margin: 0; font-size: var(--text-md); font-weight: var(--weight-strong); }
.count { min-width: 20px; padding: 0 6px; border-radius: var(--radius-full); background: var(--accent); color: var(--on-accent); font-size: 11px; line-height: 20px; text-align: center; }
.pairing-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 340px), 1fr)); gap: var(--space-3); }
.systems { display: grid; gap: var(--space-3); margin: 0; padding: 0; list-style: none; }
</style>
