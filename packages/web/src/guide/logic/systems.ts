/**
 * The Setup guide's Systems step: the systems it recommends adding from the marketplace (some ticked to start), and
 * where each one is on its way in: downloaded and checked, installing, connecting, waiting for its config or review,
 * live. The first two are this page's own doing; the rest follow the hub (`GuideFacts.systems.installed`).
 */
import type { GuideSystem, MarketplaceListingView } from '@fnloom/core';
import { listingAction } from '../../admin/state/marketplace.ts';

/** A system the guide recommends: its name in the marketplace, why, and whether it starts ticked. */
export interface Recommended {
  readonly name: string;
  readonly why: string;
  readonly ticked: boolean;
}

/** The recommended systems, in the order the step lists them. */
export const RECOMMENDED: readonly Recommended[] = [
  { name: 'web', why: 'Search the web and read pages, so answers can use what is current.', ticked: true },
  { name: 'artifacts', why: 'Documents, diagrams, spreadsheets and slide decks the chat writes with you, exported to Word, PDF, Excel and more.', ticked: true },
  { name: 'database', why: 'Ask questions of a SQL database in plain words, with charts of the answers.', ticked: true },
  { name: 'images', why: 'Make and edit pictures (needs a model for pictures under Models › Roles).', ticked: false },
  { name: 'claude', why: 'Run Claude Code sessions on this machine from the hub.', ticked: false },
  { name: 'mcp', why: 'Use the tools of any MCP server as fns.', ticked: false },
];

/** Where one system is on its way in. */
export type InstallStage = 'checking' | 'checked' | 'installing' | 'connecting' | 'config' | 'review' | 'live' | 'failed';

/** What this page did with a listing: checked it (with its review) or installed it, or why it failed. */
export type InstallPhase = 'checking' | 'checked' | 'installing' | 'installed' | 'failed';

/** A stage's words. */
export const STAGE_WORDS: Readonly<Record<InstallStage, string>> = {
  checking: 'Downloading and checking…',
  checked: 'Checked: ready to install',
  installing: 'Installing…',
  connecting: 'Starting and connecting…',
  config: 'Needs its config',
  review: 'Waiting for your review',
  live: 'Live',
  failed: 'Didn’t install',
};

/** The stages in order, for the progress line under each system. */
export const STAGE_ORDER: readonly InstallStage[] = ['checking', 'installing', 'connecting', 'review', 'live'];

/** Where a system is: from the hub once it knows the system, else from what this page did. */
export function installStage(phase: InstallPhase | undefined, system: GuideSystem | undefined): InstallStage | undefined {
  if (system !== undefined && phase !== 'checking' && phase !== 'checked' && phase !== 'installing') {
    if (system.needsConfig) { return 'config'; }
    if (system.status === 'pairing' || system.status === 'disconnected') { return 'connecting'; }
    return system.stage === 'installed' ? 'review' : 'live';
  }
  if (phase === 'installed') { return 'connecting'; }
  return phase;
}

/** How far along the stages a system is, from 0 to 1, for its bar. */
export function stageShare(stage: InstallStage): number {
  if (stage === 'config') { return STAGE_ORDER.indexOf('review') / (STAGE_ORDER.length - 1); }
  if (stage === 'checked') { return 0.15; }
  if (stage === 'failed') { return 0; }
  return STAGE_ORDER.indexOf(stage) / (STAGE_ORDER.length - 1);
}

/** The recommended systems the marketplace lists here, each with its listing, in the step's order. */
export function recommendedListings(listings: readonly MarketplaceListingView[]): { readonly pick: Recommended; readonly listing: MarketplaceListingView }[] {
  return RECOMMENDED.flatMap((pick) => {
    const listing = listings.find((one) => one.name === pick.name);
    return listing === undefined ? [] : [{ pick, listing }];
  });
}

/** Whether the page can install a listing (not installed yet, not locked, not one to run on your own computer). */
export function installable(listing: MarketplaceListingView): boolean {
  return listingAction(listing) === 'install';
}
