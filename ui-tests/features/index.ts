/** Every UI feature, in the order `npm run ui-tests` runs them (signing in first, the slow model turns last). */
import type { Feature } from '../kit.ts';
import accessibility from './accessibility.ts';
import adminActorSettings from './admin-actor-settings.ts';
import adminLimits from './admin-limits.ts';
import adminLlm from './admin-llm.ts';
import adminModels from './admin-models.ts';
import adminPolicies from './admin-policies.ts';
import vault from './vault.ts';
import adminResources from './admin-resources.ts';
import adminRuns from './admin-runs.ts';
import adminSystem from './admin-system.ts';
import adminSystems from './admin-systems.ts';
import systemStorage from './system-storage.ts';
import contextReview from './context-review.ts';
import contextTabs from './context-tabs.ts';
import contextPlans from './context-plans.ts';
import approvals from './approvals.ts';
import attachments from './attachments.ts';
import budget from './budget.ts';
import limits from './limits.ts';
import build5Feedback from './build5-feedback.ts';
import build6Install from './build6-install.ts';
import build6Screens from './build6-screens.ts';
import build6Added from './build6-added.ts';
import build7Review from './build7-review.ts';
import build7Graph from './build7-graph.ts';
import build8Data from './build8-data.ts';
import build8Changes from './build8-changes.ts';
import approvalCards from './approval-cards.ts';
import widgetsCharts from './widgets-charts.ts';
import widgetChrome from './widget-chrome.ts';
import widgetDrill from './widget-drill.ts';
import searchPills from './search-pills.ts';
import schedulePages from './schedule-pages.ts';
import chatList from './chat-list.ts';
import chatSteady from './chat-steady.ts';
import chatDetail from './chat-detail.ts';
import chatPolish from './chat-polish.ts';
import compactionCost from './compaction-cost.ts';
import composerFit from './composer-fit.ts';
import costWarning from './cost-warning.ts';
import chatManage from './chat-manage.ts';
import modelShown from './model-shown.ts';
import chatShell from './chat-shell.ts';
import chatModes from './chat-modes.ts';
import commands from './commands.ts';
import contextGraph from './context-graph.ts';
import contextItems from './context-items.ts';
import drawerLive from './drawer-live.ts';
import fnDisplay from './fn-display.ts';
import fnSignature from './fn-signature.ts';
import fnMetrics from './fn-metrics.ts';
import hubMcps from './hub-mcps.ts';
import instances from './instances.ts';
import connectAccounts from './connect-accounts.ts';
import connectCode from './connect-code.ts';
import sourceAccounts from './source-accounts.ts';
import disconnectWarning from './disconnect-warning.ts';
import invalidInput from './invalid-input.ts';
import ginEditors from './gin-editors.ts';
import composer from './composer.ts';
import header from './header.ts';
import inbox from './inbox.ts';
import chatNotices from './chat-notices.ts';
import invoke from './invoke.ts';
import liveRuns from './live-runs.ts';
import markdown from './markdown.ts';
import mentions from './mentions.ts';
import modelCalls from './model-calls.ts';
import modelPicker from './model-picker.ts';
import modelRoles from './model-roles.ts';
import qrPairing from './qr-pairing.ts';
import pairing from './pairing.ts';
import messageActions from './message-actions.ts';
import messageDetails from './message-details.ts';
import motion from './motion.ts';
import people from './people.ts';
import reasoning from './reasoning.ts';
import renderers from './renderers.ts';
import resourceBrowser from './resource-browser.ts';
import responsive from './responsive.ts';
import runCards from './run-cards.ts';
import runDrawer from './run-drawer.ts';
import reconnect from './reconnect.ts';
import connection from './connection.ts';
import scrolling from './scrolling.ts';
import sessionSettings from './session-settings.ts';
import security from './security.ts';
import settings from './settings.ts';
import shortcuts from './shortcuts.ts';
import signIn from './sign-in.ts';
import states from './states.ts';
import streaming from './streaming.ts';
import suggestions from './suggestions.ts';
import themes from './themes.ts';
import timestamps from './timestamps.ts';
import turnControls from './turn-controls.ts';
import turnTree from './turn-tree.ts';
import costAndRetries from './cost-and-retries.ts';
import undo from './undo.ts';
import uploads from './uploads.ts';
import phone from './phone.ts';
import phoneSignIn from './phone-sign-in.ts';
import chatMessages from './chat-messages.ts';
import urlReload from './url-reload.ts';
import urlState from './url-state.ts';
import viewers from './viewers.ts';

export const FEATURES: readonly Feature[] = [
  signIn, chatShell, urlState, urlReload, responsive, header, themes, motion, scrolling, markdown, messageActions, messageDetails, reasoning, timestamps,
  runCards, runDrawer, fnDisplay, fnSignature, turnTree, costAndRetries, renderers, composer, mentions, commands, suggestions, people, budget, limits, sessionSettings, modelPicker, shortcuts, accessibility,
  inbox, chatNotices, settings, invoke, drawerLive, liveRuns, turnControls, chatList, chatSteady, chatDetail, chatPolish, compactionCost, composerFit, costWarning, chatManage, modelShown, attachments, uploads, undo, reconnect, connection, states,
  adminSystems, pairing, adminSystem, adminModels, adminLimits, adminPolicies, vault, adminActorSettings, adminRuns, adminLlm, adminResources,
  ginEditors, resourceBrowser, viewers,
  modelRoles, chatModes, contextGraph, contextItems, invalidInput, modelCalls, fnMetrics, hubMcps, instances, connectAccounts, connectCode, sourceAccounts, disconnectWarning, qrPairing,
  streaming, approvals, build5Feedback, build6Screens, build6Install, build6Added, searchPills, build7Review, build7Graph, build8Data, build8Changes, approvalCards, widgetsCharts, widgetChrome, widgetDrill,
  schedulePages, security, systemStorage, contextReview, contextTabs, contextPlans, phone, phoneSignIn, chatMessages,
];
