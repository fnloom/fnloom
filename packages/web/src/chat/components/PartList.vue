<script setup lang="ts" generic="P extends MessagePart | OutgoingPart">
/**
 * The parts a person wrote, in order: their words (line breaks kept, long tokens wrapping), mention chips, command
 * chips, invocation chips (`!bash`, as typed; the run's card under the message shows its args and status) and files;
 * a picture the hub kept shows as a thumbnail (with its marks) that opens large with its actions. What the hub and hooks
 * added for the model is not here: the message shows it
 * as one dimmed "Added for the model" row. It draws a stored message's parts or a message still on its way (the
 * composer's parts); its mention events carry the part as it was given. A file the hub kept (not a picture: those
 * have their own actions) saves into the files system's folders from its chip, where the person may (`saveToFiles`).
 */
import type { MessagePart, OutgoingPart, QualifiedName, ResourceUri, RunId } from '@fnloom/core';
import { computed, inject } from 'vue';
import { IMAGE_CONTROLLER } from '../../images/app.ts';
import { IMAGE_CHAT } from '../../ui/image/actions.ts';
import { UiIcon, UiImage } from '../../ui/index.ts';
import { formatBytes } from '../logic/format.ts';
import { fnLabel, localName } from '../logic/labels.ts';
import MentionChip from './MentionChip.vue';

/** A mention among the parts given. */
type Mention = Extract<P, { type: 'mention' }>;

defineProps<{
  parts: readonly P[];
  /** A command's name for its context (`fs/tree` → `tree`). */
  commandName: (context: QualifiedName) => string;
}>();
const emit = defineEmits<{ hover: [part: Mention, anchor: HTMLElement]; leave: []; open: [part: Mention, anchor: HTMLElement]; run: [run: RunId] }>();

const images = inject(IMAGE_CONTROLLER, undefined);
const imageChat = inject(IMAGE_CHAT, undefined);
/** Whether a kept file's chip offers "Save to files". */
const canSave = computed(() => images?.canSaveToFiles() === true);
function saveFile(uri: ResourceUri, name: string): void {
  void images?.saveToFiles(imageChat, uri, name);
}
</script>

<template>
  <span class="parts">
    <template v-for="(part, i) in parts" :key="i">
      <span v-if="part.type === 'text'" class="text">{{ part.text }}</span>
      <MentionChip
        v-else-if="part.type === 'mention'" :label="part.label" :provider="part.provider"
        @hover="emit('hover', part, $event)" @leave="emit('leave')" @open="emit('open', part, $event)"
      />
      <span v-else-if="part.type === 'command'" class="command" data-testid="command-chip" :title="part.context">
        /{{ commandName(part.context) }}<span v-for="(value, name) in part.args" :key="name" class="arg">{{ value }}</span>
      </span>
      <button
        v-else-if="part.type === 'invocation'" type="button" class="invocation touch-target" data-testid="invocation-chip" :title="`${fnLabel(part.fn)}: open the run`"
        @click="emit('run', part.run)"
      >
        !{{ localName(part.fn) }}
      </button>
      <UiImage
        v-else-if="part.type === 'file' && 'uri' in part && part.uri !== undefined && part.ref.mime.startsWith('image/')" class="picture"
        :src="part.uri" :uri="part.uri" :name="part.name" :alt="part.name" :mime="part.ref.mime" :content-ref="part.ref" :markup="part.markup" where="message" size="thumb"
      />
      <span v-else-if="part.type === 'file'" class="file" data-testid="file-chip" :title="`${part.name} · ${part.ref.mime}`">
        <UiIcon :name="part.ref.mime.startsWith('image/') ? 'image' : 'file'" :size="13" />
        <span class="file-name">{{ part.name }}</span>
        <span class="file-size">{{ formatBytes(part.ref.size) }}</span>
        <button
          v-if="canSave && 'uri' in part && part.uri !== undefined" type="button" class="file-save" data-testid="file-save" :aria-label="`Save ${part.name} to files`" title="Save to files"
          @click="saveFile(part.uri, part.name)"
        >
          <UiIcon name="folder" :size="12" />
        </button>
      </span>
    </template>
  </span>
</template>

<style scoped>
.parts { white-space: pre-wrap; overflow-wrap: anywhere; word-break: break-word; }
.command, .invocation, .file {
  display: inline-flex; align-items: center; gap: 4px; max-width: 100%; height: 24px; padding: 0 8px; margin: 0 1px; vertical-align: baseline;
  border-radius: var(--radius-full); font-size: 0.92em; white-space: nowrap;
}
.command { background: color-mix(in oklch, currentColor 12%, transparent); font-family: var(--mono); }
.arg { margin-left: 6px; opacity: 0.8; overflow: hidden; text-overflow: ellipsis; }
.invocation { border: 0; background: color-mix(in oklch, currentColor 12%, transparent); color: inherit; font-family: var(--mono); font-size: 0.92em; text-decoration: underline dotted color-mix(in oklch, currentColor 40%, transparent); }
.invocation:focus-visible { outline: none; box-shadow: var(--ring); }
.picture { margin: 2px 4px 2px 0; white-space: normal; }
.file { background: color-mix(in oklch, currentColor 10%, transparent); }
.file-name { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
.file-size { opacity: 0.7; }
.file-save { display: inline-grid; place-items: center; width: 20px; height: 20px; margin-right: -4px; padding: 0; border: 0; border-radius: var(--radius-full); background: transparent; color: inherit; cursor: pointer; }
.file-save:hover { background: color-mix(in oklch, currentColor 14%, transparent); }
.file-save:focus-visible { outline: none; box-shadow: var(--ring); }
</style>
