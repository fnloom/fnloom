/**
 * Installing a marketplace listing, as the Browse systems page and the install dialog's Marketplace choice both do: a
 * paid system an extension package carries installs at once (it comes with the license); a package first shows its
 * review from the hub (`MarketplaceReviewDialog`), and Install there installs exactly the package reviewed. The
 * listings are then searched again (with `words()`), so the listing shows installed.
 */
import type { MarketplaceListingView, MarketplaceReview } from '@fnloom/core';
import { computed, shallowRef } from 'vue';
import { useStores } from '../../state/stores.ts';

/** A listing whose review is open, and the review. */
export interface OpenReview {
  readonly listing: MarketplaceListingView;
  readonly review: MarketplaceReview;
}

/** The review → install flow over the stores' marketplace; `installed` runs after an install succeeded. */
export function useMarketplaceInstall(options: {
  /** The words searched, to search again after an install. */
  readonly words: () => string;
  /** After an install: by default the toast only. */
  readonly installed?: (listing: MarketplaceListingView, version: string) => void | Promise<void>;
}) {
  const { marketplace: market, toasts } = useStores();
  const reviewing = shallowRef<OpenReview | undefined>(undefined);
  const reviewOpen = computed({ get: () => reviewing.value !== undefined, set: (open: boolean) => { if (!open) { reviewing.value = undefined; } } });

  async function install(listing: MarketplaceListingView, review?: MarketplaceReview): Promise<void> {
    const result = await market.install(listing, options.words(), review);
    if (!result.ok) { toasts.error(result.problem); return; }
    const name = listing.title ?? listing.name;
    if (listing.installed !== undefined) {
      toasts.ok(`Upgraded ${name} to ${result.value.version}`.trim(), 'Changes it makes to what it offers wait for review on its page.');
    } else {
      toasts.ok(`Installed ${name} ${result.value.version}`.trim(), 'It pairs and starts by itself; review what it adds on its page before anyone can use it.');
    }
    await options.installed?.(listing, result.value.version);
  }

  /** Install a listing: a carried paid system at once, a package after its review. */
  async function start(listing: MarketplaceListingView): Promise<void> {
    if (listing.install.type === 'license') { await install(listing); return; }
    const review = await market.review(listing);
    if (!review.ok) { toasts.error(review.problem); return; }
    reviewing.value = { listing, review: review.value };
  }

  /** Install the package whose review is open. */
  async function confirm(): Promise<void> {
    const open = reviewing.value;
    if (open === undefined) { return; }
    reviewing.value = undefined;
    await install(open.listing, open.review);
  }

  return { reviewing, reviewOpen, start, confirm };
}
