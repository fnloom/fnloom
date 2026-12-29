/**
 * The app's components a system page reuses (`PageHost.components`, the SDK's `SharedComponents`): the page frame, the
 * text input, the markdown view, icons, the empty and load states, the chat's reasoning block and typing dots, the resource viewer and
 * the gin value editor; the app's controls (button, select, text area, dialog, banner, badge, skeleton) and fn pills; and
 * the chat's own parts for an approval, a conversation and the composer (item 8); and the admin pages' parts (tabs, a
 * segmented control, a switch, a chip input, an icon button, a card, the fn list, facts and the confirm dialog), for a
 * system's admin page; the picture (with its image actions) and the markup component; the event log and the sharing card. A system draws with these,
 * so its page looks and behaves like the app's own.
 *
 * The app's parts beyond the kit's controls are async components, loaded when a page first draws one, so the app's
 * first page (which provides these to every system page) doesn't carry the conversation, the composer, forms and the rest.
 */
import type { AppPartComponents, PageFormat, SharedComponents } from '@fnloom/sdk';
import { defineAsyncComponent, markRaw } from 'vue';
import { formatBytes, formatCost } from '../chat/logic/format.ts';
import AppPage from '../app/AppPage.vue';
import TypingDots from '../chat/components/TypingDots.vue';
import LoadState from '../admin/components/LoadState.vue';
import PageIconButton from './PageIconButton.vue';
import {
  fullTime, relativeTime, UiBadge, UiBanner, UiButton, UiCard, UiChipInput, UiDialog, UiEmpty, UiIcon, UiImage, UiImageMarkup, UiInput, UiMarkdown, UiPopover, UiSegmented, UiSelect, UiSkeleton, UiSwitch, UiTabs, UiTextarea,
} from '../ui/index.ts';

// the app's larger parts load when a page first draws one, so the app's first page carries none of them (the kit's
// controls, the frame and the small parts above are on it already)
const ConfirmDialog = defineAsyncComponent(() => import('../admin/components/ConfirmDialog.vue'));
const FactList = defineAsyncComponent(() => import('../admin/components/FactList.vue'));
const SignInAppPart = defineAsyncComponent(() => import('../admin/components/SignInAppPart.vue'));
const ReasoningBlock = defineAsyncComponent(() => import('../chat/components/ReasoningBlock.vue'));
const FnPill = defineAsyncComponent(() => import('../fns/components/FnPill.vue'));
const GinForm = defineAsyncComponent(() => import('../gin/GinForm.vue'));
const GinValueView = defineAsyncComponent(() => import('../gin/GinValueView.vue'));
const ResourceViewer = defineAsyncComponent(() => import('../resources/ResourceViewer.vue'));
const PageApproval = defineAsyncComponent(() => import('./PageApproval.vue'));
const PageDataView = defineAsyncComponent(() => import('./PageDataView.vue'));
const PageComposer = defineAsyncComponent(() => import('./PageComposer.vue'));
const PageConversation = defineAsyncComponent(() => import('./PageConversation.vue'));
const PageFnList = defineAsyncComponent(() => import('./PageFnList.vue'));
const PagePeoplePicker = defineAsyncComponent(() => import('./PagePeoplePicker.vue'));
const PageEvents = defineAsyncComponent(() => import('./PageEvents.vue'));
const PageSharing = defineAsyncComponent(() => import('./PageSharing.vue'));
const PageRecordPicker = defineAsyncComponent(() => import('./PageRecordPicker.vue'));

/** Each shared component under its SDK name, never wrapped in a reactive proxy. Its props are checked against the SDK's. */
export const SHARED_COMPONENTS: SharedComponents = Object.freeze({
  Frame: markRaw(AppPage),
  Input: markRaw(UiInput),
  Markdown: markRaw(UiMarkdown),
  Icon: markRaw(UiIcon),
  Empty: markRaw(UiEmpty),
  LoadState: markRaw(LoadState),
  Reasoning: markRaw(ReasoningBlock),
  Typing: markRaw(TypingDots),
  ResourceViewer: markRaw(ResourceViewer),
  ValueEditor: markRaw(GinValueView),
  DataView: markRaw(PageDataView),
  Button: markRaw(UiButton),
  Select: markRaw(UiSelect),
  Textarea: markRaw(UiTextarea),
  Dialog: markRaw(UiDialog),
  Popover: markRaw(UiPopover),
  Form: markRaw(GinForm),
  Banner: markRaw(UiBanner),
  Badge: markRaw(UiBadge),
  Skeleton: markRaw(UiSkeleton),
  FnPill: markRaw(FnPill),
  Approval: markRaw(PageApproval),
  Conversation: markRaw(PageConversation),
  Composer: markRaw(PageComposer),
  Image: markRaw(UiImage),
  ImageMarkup: markRaw(UiImageMarkup),
  RecordPicker: markRaw(PageRecordPicker),
  Events: markRaw(PageEvents),
  Sharing: markRaw(PageSharing),
});

/** The admin pages' parts under their SDK names (`AppParts.components`), for a system's admin page. */
export const APP_PART_COMPONENTS: AppPartComponents = Object.freeze({
  Tabs: markRaw(UiTabs),
  Segmented: markRaw(UiSegmented),
  Switch: markRaw(UiSwitch),
  ChipInput: markRaw(UiChipInput),
  IconButton: markRaw(PageIconButton),
  Card: markRaw(UiCard),
  FnList: markRaw(PageFnList),
  Facts: markRaw(FactList),
  Confirm: markRaw(ConfirmDialog),
  People: markRaw(PagePeoplePicker),
  SignInApp: markRaw(SignInAppPart),
});

/** Money and times as the app writes them (`PageHost.format`): the chat's cost, and the app's relative and full times. */
export const PAGE_FORMAT: PageFormat = Object.freeze({
  cost: formatCost,
  relativeTime: (at: number, now: number) => relativeTime(at, now),
  fullTime: (at: number) => fullTime(at),
});

/** Sizes as the app writes file sizes (`AppParts.bytes`). */
export const pageBytes = (count: number): string => formatBytes(count);
