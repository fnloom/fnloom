<script setup lang="ts">
/**
 * One top-level block of a markdown document as a component of its own: drawn again only when its block or its hooks
 * are other objects, or something it read while drawing changes (a held image let through, a cite that arrived). With
 * `MarkdownParser`, an answer streaming in redraws only its last blocks.
 */
import type { MdBlock } from './ast.ts';
import { renderBlocks, type RenderHooks } from './render.ts';

const props = defineProps<{ node: MdBlock; hooks: RenderHooks }>();
const Drawn = (): ReturnType<typeof renderBlocks> => renderBlocks([props.node], props.hooks);
</script>

<template>
  <Drawn />
</template>
