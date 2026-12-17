/**
 * The app's components a system page reuses (`PageHost.components`, the SDK's `SharedComponents`): the page frame, the
 * text input, the markdown view, icons, the empty and load states, the chat's reasoning block and typing dots, the resource viewer and
 * the gin value editor; the app's controls (button, select, text area, dialog, banner, badge, skeleton) and fn pills; and
 * the chat's own parts for an approval, a conversation and the composer (item 8); and the admin pages' parts (tabs, a
 * segmented control, a switch, a chip input, an icon button, a card, the fn list, facts and the confirm dialog), for a
 * system's admin page; the picture (with its image actions) and the markup component; the event log and the sharing card. A system draws with these,
 * so its page looks and behaves like the app's own.
 */
import type { AppPartComponents, PageFormat, SharedComponents } from '@fnloom/sdk';
import { markRaw } from 'vue';
import ConfirmDialog from '../admin/components/ConfirmDialog.vue';
import FactList from '../admin/components/FactList.vue';
import LoadState from '../admin/components/LoadState.vue';
import SignInAppPart from '../admin/components/SignInAppPart.vue';
import AppPage from '../app/AppPage.vue';
import ReasoningBlock from '../chat/components/ReasoningBlock.vue';
import { formatBytes, formatCost } from '../chat/logic/format.ts';
import TypingDots from '../chat/components/TypingDots.vue';
import FnPill from '../fns/components/FnPill.vue';
import GinForm from '../gin/GinForm.vue';
import GinValueView from '../gin/GinValueView.vue';
import ResourceViewer from '../resources/ResourceViewer.vue';
import {
  fullTime, relativeTime, UiBadge, UiBanner, UiButton, UiCard, UiChipInput, UiDialog, UiEmpty, UiIcon, UiImage, UiImageMarkup, UiInput, UiMarkdown, UiPopover, UiSegmented, UiSelect, UiSkeleton, UiSwitch, UiTabs, UiTextarea,
} from '../ui/index.ts';
import PageApproval from './PageApproval.vue';
import PageDataView from './PageDataView.vue';
import PageComposer from './PageComposer.vue';
import PageConversation from './PageConversation.vue';
import PageFnList from './PageFnList.vue';
import PageIconButton from './PageIconButton.vue';
import PagePeoplePicker from './PagePeoplePicker.vue';
import PageEvents from './PageEvents.vue';
import PageSharing from './PageSharing.vue';
import PageRecordPicker from './PageRecordPicker.vue';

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
