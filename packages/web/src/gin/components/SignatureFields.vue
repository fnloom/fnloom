<script setup lang="ts">
/**
 * A signature's args (or an obj's fields) as a list: each one's name, an "optional" badge, its type as a chip and its
 * description underneath. A field that is an obj (or a list of them) lists its own fields below, folded or open by
 * its chevron.
 */
import { UiIcon } from '../../ui/index.ts';
import { fieldsOf, typeTokens, type SigField, type SigType } from '../logic/signature.ts';
import SignatureTokens from './SignatureTokens.vue';

defineOptions({ name: 'SignatureFields' });

const props = defineProps<{
  fields: readonly SigField[];
  /** Where these fields are (`limits`), so each fold keeps its state. */
  path?: string;
  depth?: number;
  isOpen: (id: string, depth: number) => boolean;
}>();
const emit = defineEmits<{ toggle: [id: string, depth: number] }>();

const depthOf = (): number => props.depth ?? 0;
const idOf = (field: SigField): string => (props.path === undefined || props.path === '' ? field.name : `${props.path}.${field.name}`);
/** The type's chip: whole for a plain type, its name alone for an obj whose fields list below (`obj`, `list<obj>`). */
function chip(type: SigType): ReturnType<typeof typeTokens> {
  return fieldsOf(type) === undefined ? typeTokens(type) : typeTokens(strip(type));
}
function strip(type: SigType): SigType {
  return { name: type.name, generics: type.generics.map(strip), options: type.fields === undefined ? type.options : [] };
}
</script>

<template>
  <ul class="fields" :class="{ nested: depthOf() > 0 }">
    <li v-for="field in fields" :key="field.name" class="field" :data-testid="depthOf() > 0 ? 'signature-field' : path === '→' ? 'signature-return' : 'signature-arg'" :data-arg="field.name">
      <div class="row">
        <button
          v-if="fieldsOf(field.type)" type="button" class="fold" :aria-expanded="isOpen(idOf(field), depthOf() + 1) ? 'true' : 'false'"
          :aria-label="`${isOpen(idOf(field), depthOf() + 1) ? 'Hide' : 'Show'} the fields of ${field.name}`" data-testid="signature-fold"
          @click="emit('toggle', idOf(field), depthOf() + 1)"
        >
          <UiIcon :name="isOpen(idOf(field), depthOf() + 1) ? 'chevron-down' : 'chevron-right'" :size="12" />
        </button>
        <code class="name">{{ field.name }}</code>
        <span v-if="field.optional" class="optional">optional</span>
        <code class="type"><SignatureTokens :segments="chip(field.type)" /></code>
        <button v-if="fieldsOf(field.type) && !isOpen(idOf(field), depthOf() + 1)" type="button" class="count" @click="emit('toggle', idOf(field), depthOf() + 1)">
          {{ fieldsOf(field.type)?.length }} {{ fieldsOf(field.type)?.length === 1 ? 'field' : 'fields' }}
        </button>
      </div>
      <p v-if="field.doc" class="doc">{{ field.doc }}</p>
      <SignatureFields
        v-if="fieldsOf(field.type) && isOpen(idOf(field), depthOf() + 1)" :fields="fieldsOf(field.type) ?? []" :path="idOf(field)" :depth="depthOf() + 1"
        :is-open="isOpen" @toggle="(id, d) => emit('toggle', id, d)"
      />
    </li>
  </ul>
</template>

<style scoped>
.fields { display: grid; gap: var(--space-2); margin: 0; padding: 0; list-style: none; min-width: 0; }
.fields.nested { margin-top: var(--space-2); padding-left: var(--space-3); border-left: 2px solid var(--border); }
.field { display: grid; gap: 2px; min-width: 0; }
.row { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-1) var(--space-2); min-width: 0; }
.name { font: var(--weight-strong) var(--text-sm) var(--mono); color: var(--text); }
.type {
  max-width: 100%; padding: 1px 6px; border-radius: var(--radius-sm); background: var(--code-bg); font: var(--text-xs)/1.5 var(--mono);
  overflow-wrap: anywhere;
}
.optional { padding: 0 6px; border-radius: var(--radius-full); background: var(--surface-2); color: var(--text-dim); font-size: var(--text-xs); line-height: 18px; }
.fold { display: inline-grid; place-items: center; width: 20px; height: 20px; margin-left: -4px; padding: 0; border: 0; border-radius: var(--radius-sm); background: transparent; color: var(--text-dim); cursor: pointer; }
.fold:hover { background: var(--surface-2); color: var(--text); }
.count { padding: 0 6px; border: 1px solid var(--border); border-radius: var(--radius-full); background: transparent; color: var(--text-dim); font-size: var(--text-xs); line-height: 18px; cursor: pointer; }
.fold:focus-visible, .count:focus-visible { outline: none; box-shadow: var(--ring); }
.doc { margin: 0; color: var(--text-dim); font-size: var(--text-sm); line-height: var(--leading); }
</style>
