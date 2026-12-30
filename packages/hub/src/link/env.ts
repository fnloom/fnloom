/**
 * The packaging tunables (link module): where pairing links point, how auto-pair attempts are limited, and how
 * installed packages get their externals.
 */
import { env } from '@ayepi/env';
import { STORE_HOLD, STORE_LEASE, STORE_MOVE_DRAIN } from '@fnloom/core';
import { z } from 'zod';

export const packagingEnv = env({
  FNLOOM_PUBLIC_URL: z.url().optional().describe(
    'The hub as a phone or another machine reaches it, for pairing links and QR codes and the URLs of inbound webhooks (`https://hub.example`). Unset: built from the address the system used to reach the hub (webhooks: FNLOOM_URL).',
  ),
  FNLOOM_AUTO_PAIR_LIMIT: z.number().int().min(1).default(10).describe('Most auto-pair attempts per address, and per secret, in FNLOOM_AUTO_PAIR_WINDOW.'),
  FNLOOM_AUTO_PAIR_WINDOW: z.number().int().min(1_000).default(600_000).describe('The window auto-pair attempts are counted in, in milliseconds.'),
  FNLOOM_AUTO_PAIR_EXPIRY: z.number().int().min(60_000).default(90 * 24 * 60 * 60 * 1000).describe('How long an auto-pair secret lasts when the admin picks no expiry, in milliseconds (90 days).'),
  FNLOOM_PACKAGE_MAX: z.number().int().min(1_024).default(200_000_000).describe('The largest package zip or data export the hub unpacks, in bytes (unpacked).'),
  FNLOOM_BUNDLED_SYSTEMS: z.string().default('').describe(
    'Build 9: the folder of bundled system folders an admin adds instances of from the browser (an MCP server, an API service). Empty: the repository `systems/` folder beside the hub package.',
  ),
  FNLOOM_NPM: z.string().default(process.platform === 'win32' ? 'npm.cmd' : 'npm').describe('The npm the hub installs packages and their native externals with.'),
  FNLOOM_STORE_LEASE: z.number().int().min(1_000).default(STORE_LEASE).describe(
    'How long a transaction on a store the hub keeps may go without a statement before the hub rolls it back, in milliseconds.',
  ),
  FNLOOM_STORE_HOLD: z.number().int().min(0).default(STORE_HOLD).describe(
    'How long a call to a system whose store isn\'t ready yet waits before it is refused ("getting its storage ready"), in milliseconds.',
  ),
  FNLOOM_STORE_MOVE_DRAIN: z.number().int().min(0).default(STORE_MOVE_DRAIN).describe(
    'How long a store move gives the runs still going on its system to finish before it asks the admin to cancel them or keep waiting, in milliseconds.',
  ),
});

/** The parsed packaging tunables. */
export type PackagingEnv = ReturnType<typeof packagingEnv.parse>;

/**
 * Build 7: review before going live, and enforcing what systems declare. A newly paired system waits for an admin to
 * review it and go live; a live system's contract changes wait as a pending review. Every call past a system's grants
 * is refused and logged; one that keeps going is paused.
 */
export const reviewEnv = env({
  FNLOOM_REVIEW_SYSTEMS: z.boolean().default(true).describe(
    'Whether a newly paired system waits for an admin to review it and go live, and a live system\'s contract changes wait for approval. Off: systems go live as they pair (tests, a hub only you use).',
  ),
  FNLOOM_GRANTS: z.enum(['enforce', 'log']).default('enforce').describe(
    'What the hub does with a call past what a system declared (its grants, fn modes, types and calls): `enforce` refuses and logs it; `log` only logs it (development).',
  ),
  FNLOOM_REFUSALS_PAUSE: z.number().int().min(1).default(20).describe('Refusals of one system within FNLOOM_REFUSALS_WINDOW that switch its functions off and tell the admins.'),
  FNLOOM_REFUSALS_WINDOW: z.number().int().min(1_000).default(600_000).describe('The window refusals are counted in, in milliseconds.'),
});

/** The parsed review tunables. */
export type ReviewEnv = ReturnType<typeof reviewEnv.parse>;
