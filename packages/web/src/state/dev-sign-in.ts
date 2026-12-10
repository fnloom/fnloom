/**
 * Dev sign-in links (`npm run dev:link`, development hubs only): the sign-in page finds the token in the fragment
 * (`#dev=`), and posts it to the hub's `/dev-sign-in`, which answers a normal sign-in's tokens and where to go next.
 * A hub that doesn't take them answers 404.
 */
import { Tokens } from '@fnloom/core';
import { z } from 'zod';
import { Problem } from './problems.ts';

/** The fragment key a dev link's token is under (the hub's `DEV_SIGN_IN_KEY`). */
export const DEV_SIGN_IN_KEY = 'dev';
/** Where the token is posted (the hub's `DEV_SIGN_IN_PATH`). */
export const DEV_SIGN_IN_PATH = '/dev-sign-in';

const Redeemed = z.object({ tokens: Tokens, to: z.string().optional() });
const Refused = z.object({ reason: z.string() });

/** A redeemed link: the tokens, and the page the link asked for. */
export type DevSignInRedeemed = z.infer<typeof Redeemed>;

/** Swap a dev link's token for a sign-in; throws a `Problem` with the hub's reason when it can't be used. */
export async function redeemDevSignIn(token: string, fetcher: typeof fetch = fetch): Promise<DevSignInRedeemed> {
  const response = await fetcher(DEV_SIGN_IN_PATH, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token }) });
  const body: unknown = await response.json().catch(() => undefined);
  if (response.ok) return Redeemed.parse(body);
  if (response.status === 404) throw new Problem('This hub doesn’t take dev sign-in links (they are on only for development hubs). Sign in with your password.');
  const refused = Refused.safeParse(body);
  throw new Problem(refused.success ? refused.data.reason : 'That dev sign-in link didn’t work. Make a new one: npm run dev:link.');
}
