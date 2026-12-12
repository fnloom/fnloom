<script setup lang="ts">
/**
 * People: the tabs extensions add (`api.addPeopleTab`, each its own route, `/admin/people/<id>`), such as who can sign
 * in, their groups and how they sign in, with the components extensions put under the open tab (the `people.page`
 * slot). `/admin/people` opens the first tab. Where a tab fnloom Pro adds is missing (People, Service accounts), a
 * locked tab stands in for it (`/admin/people?feature=<id>`, `pro/`), saying what it does and where to get it; a hub
 * for one person opens on the first of those.
 */
import { computed, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import AppPage from '../../app/AppPage.vue';
import { ROUTES } from '../../app/routes.ts';
import ExtensionSlot from '../../extensions/ExtensionSlot.vue';
import { useExtensions } from '../../extensions/inject.ts';
import { inlineComponent } from '../../extensions/registry.ts';
import { UiEmpty, UiTabs, type TabItem } from '../../ui/index.ts';
import { pageIcon } from '../../system-pages/logic.ts';
import { missingAt, missingFeatures, proTabLink } from '../../pro/missing.ts';
import ProPanel from '../../pro/ProPanel.vue';
import SpendPanel from '../components/SpendPanel.vue';

const route = useRoute();
const router = useRouter();

const extensions = useExtensions();
/** The tabs extensions add, each by its route's name (its tab's value). */
const added = computed(() => extensions.peopleTabs().map((entry) => ({
  value: entry.routeName, label: entry.item.label, icon: pageIcon(entry.item.icon), component: inlineComponent(entry.item),
})));
/** The locked tabs, for what fnloom Pro adds here that no extension brings; each by `pro:<feature>`. */
const locked = computed(() => missingAt(extensions, 'people-tab').map((feature) => ({ value: `pro:${feature.id}`, feature })));
/** The tab open, when the route is one. */
const here = computed(() => added.value.find((entry) => entry.value === route.name));
/** The locked tab open: the one `?feature=` names, or the first when there are no real tabs. */
const lockedHere = computed(() => {
  if (route.name !== ROUTES.people) return undefined;
  const asked = route.query['feature'];
  return locked.value.find((entry) => entry.feature.id === asked) ?? (added.value.length === 0 ? locked.value[0] : undefined);
});
/** What the locked tab lists with its feature (`with` in the catalog), those still missing. */
const also = computed(() => {
  const ids = lockedHere.value?.feature.with ?? [];
  return missingFeatures(extensions).filter((feature) => ids.includes(feature.id));
});
const tab = computed<string>({
  get: () => here.value?.value ?? lockedHere.value?.value ?? '',
  // a tab is a place (Back returns to it)
  set: (next) => {
    const pro = locked.value.find((entry) => entry.value === next);
    void router.push(pro === undefined ? { name: next } : proTabLink(pro.feature.id));
  },
});
const tabs = computed<readonly TabItem<string>[]>(() => [
  ...added.value.map((entry) => ({ value: entry.value, label: entry.label, icon: entry.icon })),
  ...locked.value.map((entry) => ({ value: entry.value, label: entry.feature.place.label, icon: entry.feature.place.icon })),
]);

// /admin/people opens the first real tab, once there is one (a locked tab asked for by name stays open)
watch([() => route.name, () => added.value[0]?.value], ([name, first]) => {
  if (name === ROUTES.people && first !== undefined && route.query['feature'] === undefined) void router.replace({ name: first });
}, { immediate: true });
</script>

<template>
  <AppPage title="People" guide="people" description="Who can sign in, the groups they are in, and how they sign in.">
    <UiTabs v-if="tabs.length > 1" v-model="tab" :tabs="tabs" label="People" />
    <component :is="here.component" v-if="here" :data-testid="`people-tab-${here.value}`" />
    <ProPanel v-else-if="lockedHere" :feature="lockedHere.feature" :also="also" />
    <UiEmpty v-else-if="tabs.length === 0" icon="users" title="Just you" body="This hub is for one person: you. fnloom Pro adds people and groups; Enterprise adds single sign-on." data-testid="people-none" />
    <ExtensionSlot name="people.page" :bind="{ tab }" />
    <div class="spending">
      <SpendPanel by="person" title="Spend by person" description="What each person's chats and work cost, from every model call charged to them." />
      <SpendPanel by="chat" title="Spend by chat" description="Each chat's whole cost: its own calls, its subagents' chats counted apart." />
    </div>
  </AppPage>
</template>

<style scoped>
.spending { display: grid; gap: var(--space-5, 24px); margin-top: var(--space-4); }
</style>
