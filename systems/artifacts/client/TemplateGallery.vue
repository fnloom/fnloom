<script setup lang="ts">
/** The Templates tab: each template as a card with its picture, name, kind and category; a click opens it to be used. */
import type { ResourceUri } from '@fnloom/core';
import { APP_COMPONENTS } from '@fnloom/sdk';
import { computed, inject } from 'vue';
import { kindLabel, type Opened } from './library.ts';
import TemplateThumb from './TemplateThumb.vue';

const props = defineProps<{
  items: readonly Opened[];
  /** The category shown, '' for every one. */
  category: string;
  draw: (id: string) => Promise<ResourceUri>;
}>();
const emit = defineEmits<{ use: [id: string]; category: [category: string] }>();
const parts = inject(APP_COMPONENTS, undefined);
const categories = computed(() => [...new Set(props.items.flatMap((item) => item.value.template?.category ?? []))].sort());
/** The category asked for, or every one when no template here has it. */
const picked = computed(() => (categories.value.includes(props.category) ? props.category : ''));
const shown = computed(() => (picked.value === '' ? props.items : props.items.filter((item) => item.value.template?.category === picked.value)));
</script>

<template>
  <div class="gallery">
    <div v-if="parts && categories.length > 1" class="categories" role="group" aria-label="Category">
      <component :is="parts.Button" size="sm" :variant="picked === '' ? 'secondary' : 'ghost'" @click="emit('category', '')">Every category</component>
      <component :is="parts.Button" v-for="name in categories" :key="name" size="sm" :variant="picked === name ? 'secondary' : 'ghost'" :data-testid="`template-category-${name}`" @click="emit('category', name)">{{ name }}</component>
    </div>
    <ul class="cards" data-testid="template-list">
      <li v-for="item in shown" :key="item.id">
        <button type="button" class="card" data-testid="template-card" :data-id="item.id" :aria-label="`Use ${item.value.title}`" @click="emit('use', item.id)">
          <TemplateThumb :template="item" :draw="draw" />
          <span class="words">
            <span class="name">{{ item.value.title }}</span>
            <span v-if="item.value.about !== ''" class="about">{{ item.value.about }}</span>
            <span v-if="parts" class="meta">
              <component :is="parts.Badge" tone="neutral">{{ kindLabel(item.value.kind) }}</component>
              <component :is="parts.Badge" v-if="item.shared !== undefined" tone="accent">Shared</component>
              <span v-if="item.value.template?.category !== undefined">{{ item.value.template.category }}</span>
            </span>
          </span>
        </button>
      </li>
    </ul>
  </div>
</template>

<style scoped>
.gallery { display: grid; gap: var(--space-3); min-width: 0; }
.categories { display: flex; flex-wrap: wrap; gap: var(--space-1); }
.cards { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(100%, 15rem), 1fr)); gap: var(--space-4); margin: 0; padding: 0; list-style: none; }
.cards > li { min-width: 0; }
.card {
  display: grid; grid-template-rows: auto 1fr; width: 100%; height: 100%; padding: 0; border: 1px solid var(--border); border-radius: var(--radius-lg);
  background: var(--surface); color: inherit; font: inherit; text-align: left; cursor: pointer; overflow: hidden;
}
.card:hover { border-color: var(--border-strong); }
.card:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.words { display: grid; align-content: start; gap: var(--space-1); min-width: 0; padding: var(--space-3); border-top: 1px solid var(--border); }
.name { font-weight: var(--weight-medium); overflow-wrap: anywhere; }
.about { display: -webkit-box; overflow: hidden; color: var(--text-dim); font-size: var(--text-sm); line-height: 1.45; -webkit-box-orient: vertical; -webkit-line-clamp: 2; line-clamp: 2; overflow-wrap: anywhere; }
.meta { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); color: var(--text-faint); font-size: var(--text-xs); }
</style>
