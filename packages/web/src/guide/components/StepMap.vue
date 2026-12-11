<script setup lang="ts">
/**
 * The "Where everything lives" step: every place in the app this person sees, grouped as the app groups them, each
 * with one line and a link; a place fnloom Pro or Enterprise adds shows locked on a hub without it.
 */
import { computed } from 'vue';
import { useExtensions } from '../../extensions/inject.ts';
import { EDITIONS, FEATURES } from '../../pro/catalog.ts';
import { isReal } from '../../pro/missing.ts';
import { UiBadge, UiIcon } from '../../ui/index.ts';
import { placesFor } from '../logic/places.ts';

const props = defineProps<{ admin: boolean }>();
const extensions = useExtensions();
const groups = computed(() => placesFor(props.admin));
/** The edition a place needs, on a hub without it. */
function lockedBy(feature: string | undefined): string | undefined {
  const found = feature === undefined ? undefined : FEATURES.find((one) => one.id === feature);
  return found === undefined || isReal(found, extensions) ? undefined : EDITIONS[found.edition].name;
}
</script>

<template>
  <div class="map" data-testid="guide-map">
    <section v-for="group in groups" :key="group.id" class="group">
      <h3 class="title">{{ group.title }}</h3>
      <p class="dim">{{ group.about }}</p>
      <ul class="places">
        <li v-for="place in group.places" :key="place.id">
          <RouterLink :to="place.to" class="place" data-testid="guide-place" :data-place="place.id">
            <UiIcon :name="place.icon" :size="18" class="icon" />
            <span class="text">
              <span class="label">{{ place.label }} <UiBadge v-if="lockedBy(place.feature)" tone="accent">{{ lockedBy(place.feature) }}</UiBadge></span>
              <span class="about">{{ place.about }}</span>
            </span>
          </RouterLink>
        </li>
      </ul>
    </section>
  </div>
</template>

<style scoped>
.map { display: grid; gap: var(--space-5); }
.title { margin: 0; font-size: var(--text-md); }
.dim { margin: var(--space-1) 0 var(--space-2); color: var(--text-dim); font-size: var(--text-sm); }
.places { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(100%, 16rem), 1fr)); gap: var(--space-2); margin: 0; padding: 0; list-style: none; }
.place { display: flex; gap: var(--space-3); height: 100%; padding: var(--space-3); border: 1px solid var(--border); border-radius: var(--radius); color: var(--text); text-decoration: none; background: var(--surface); }
.place:hover { border-color: var(--border-strong); background: var(--surface-2); }
.icon { flex: none; margin-top: 2px; color: var(--accent); }
.text { display: grid; gap: 2px; min-width: 0; }
.label { display: inline-flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); font-weight: var(--weight-medium); }
.about { color: var(--text-dim); font-size: var(--text-sm); }
</style>
