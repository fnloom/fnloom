/**
 * `npm run dev:link`: print a dev sign-in link for the dev hub, which signs a person in without their password
 * (`packages/hub/src/api/dev-sign-in.ts`). It reads the hub's data folder for the dev-login key (making it the first
 * time), so it needs neither the password nor the hub running; the hub takes the link only while dev sign-in links are
 * on (`npm run dev` and `npm run live` turn them on).
 *
 *   npm run dev:link                                   the admin from .env, 12 hours
 *   npm run dev:link -- --email ada@example.com        another person on the hub
 *   npm run dev:link -- --ttl 3d --to /chat/<id>       works 3 days (7 at most), opens that page
 *   npm run dev:link -- --revoke                       a new key: every link made before stops working
 *
 * Settings (the environment over `.env`): FNLOOM_DATA (default .harness), FNLOOM_PORT (default 4300),
 * FNLOOM_ADMIN_EMAIL (who the link is for when --email isn't given). --data and --port override them.
 */
import { parseArgs } from 'node:util';
import { resolve } from 'node:path';
import { env } from '@ayepi/env';
import { loadEnv } from '@ayepi/env/load';
import { HUB_PORT } from '@fnloom/core';
import { z } from 'zod';
import { rotateDevLoginKey } from '../packages/hub/src/api/dev-sign-in.ts';
import { devLinkLines, hubTakesDevLinks, makeDevLinks, parseTtl } from './dev-links.ts';
import { ROOT } from './stack.ts';

const linkEnv = env({ ...HUB_PORT, FNLOOM_DATA: z.string().default('.harness'), FNLOOM_ADMIN_EMAIL: z.email().optional() });
linkEnv.set({ ...loadEnv({ files: ['.env'] }), ...process.env });
const settings = linkEnv.parse();

const { values } = parseArgs({
  options: {
    email: { type: 'string' }, ttl: { type: 'string' }, to: { type: 'string' }, revoke: { type: 'boolean' },
    data: { type: 'string' }, port: { type: 'string' }, help: { type: 'boolean', short: 'h' },
  },
});

const fail = (message: string): never => { console.error(message); process.exit(1); };

if (values.help === true) {
  console.info('npm run dev:link -- [--email <person>] [--ttl 12h] [--to /chat/...] [--revoke] [--data .harness] [--port 4300]');
  process.exit(0);
}

const data = values.data ?? settings.FNLOOM_DATA;
const port = values.port === undefined ? settings.FNLOOM_PORT : Number(values.port);
if (!Number.isInteger(port) || port <= 0) fail(`--port must be a port number: not ${values.port ?? ''}`);

if (values.revoke === true) {
  rotateDevLoginKey(resolve(ROOT, data));
  console.info(`Revoked: every dev sign-in link made for ${data} stops working. Sessions they already opened stay signed in.`);
  if (values.email === undefined && values.ttl === undefined && values.to === undefined) process.exit(0);
}

const email = values.email ?? settings.FNLOOM_ADMIN_EMAIL ?? fail('Whose link? Give --email <person>, or set FNLOOM_ADMIN_EMAIL in .env.');
const ttl = values.ttl === undefined ? undefined : parseTtl(values.ttl) ?? fail(`--ttl must be like 12h, 30m or 3d: not ${values.ttl}`);
let links: ReturnType<typeof makeDevLinks>;
try {
  links = makeDevLinks({ data, port, email, ...(ttl === undefined ? {} : { ttl }), ...(values.to === undefined ? {} : { to: values.to }) });
} catch (error) {
  links = fail(error instanceof Error ? error.message : String(error));
}
for (const line of devLinkLines(links)) console.info(line);
const hub = await hubTakesDevLinks(port);
if (hub === 'off') console.warn(`\nThe hub on port ${String(port)} doesn't take dev sign-in links: start it with npm run dev (or set FNLOOM_DEV_LOGIN_LINKS=true on a dev hub).`);
if (hub === 'down') console.warn(`\nNo hub answers on port ${String(port)} yet; the link works once it runs with dev sign-in links on (npm run dev).`);
