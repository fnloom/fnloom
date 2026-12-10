# Signing in to Google, Microsoft, Dropbox, GitHub and GitLab

Some systems act as a person at a well-known service: Google Calendar, an Outlook calendar, and the context sources
that read a Drive folder, a SharePoint library, a Dropbox folder or a repository. The hub signs each person in to the
service itself, keeps the tokens as that person's secret, refreshes them, and hands a system only a fresh access token.

## Two ways, per provider

An admin picks, per provider, in **Settings › Sign-in apps**:

- **Sign in through fnloom.com** (fnloom Connect, the default). Works on a hub with no public address and no OAuth app
  of its own, such as one on `localhost`. Offered when fnloom.com signs in to that provider with every scope the
  hub's systems need. The hub reads fnloom.com's list (`GET https://fnloom.com/api/connect/providers`) at most once an
  hour and keeps the last answer when fnloom.com can't be reached.
- **Use your own app.** The admin registers an OAuth app with the provider, enters its client id and secret (and, for
  GitHub Enterprise Server or a self-managed GitLab, its address), and registers the hub's redirect URL,
  `<FNLOOM_URL>/connect/callback`. Once set, every sign-in to that provider goes through it and fnloom.com is never
  contacted for it. The hub's settings can set one too (`FNLOOM_OAUTH_<PROVIDER>_CLIENT_ID` and `_SECRET`); one an admin
  enters wins.

Switching a provider from one way to the other asks the people who signed in the other way to sign in again (their
connections show as needing a new sign-in; a source that used one pauses until it is reconnected). `FNLOOM_CONNECT_SERVICE=off`
turns fnloom.com off; then only "Use your own app" is offered, and the page says why.

## How fnloom Connect keeps tokens safe

1. For each sign-in the hub makes a one-time key pair and a signed state, and sends the browser to fnloom.com with
   the public key, the state and its own `/connect/callback` address.
2. fnloom.com sends the browser to the provider (with PKCE), trades the code with its client secret, seals the tokens
   to the hub's public key (X25519 + AES-256-GCM), and keeps only the sealed text, in memory, for a few minutes, under
   a one-time handle.
3. The browser comes back to the hub with the handle. The hub claims it over its own connection to fnloom.com and opens
   it with the private key, which never left the hub. A handle works once; fnloom.com keeps nothing after the claim
   and logs no tokens, codes or handles.
4. Refreshing goes through fnloom.com (the provider wants the client secret); fnloom.com passes the answer on and keeps
   nothing.

fnloom.com sends a browser straight back only to a loopback address; for any other hub address it first asks the
person to confirm the hub they are connecting.

fnloom.com takes only an https return address, or plain http on the hub's own computer (`localhost`). So the hub
picks it per sign-in: `FNLOOM_URL` when that is https; else the address the browser is on, when it is https or
`localhost`; else (a phone on `http://192.168.1.20:4420`) the hub's https address on that network, and back to the
plain http page afterwards. With the hub's secure address turned off, a browser on plain http on the network is told
to open the secure address, or to connect from the hub's own computer.

## For system authors

A system that acts as a person at one of these providers declares `connect: { …, how: { flow: 'provider', provider,
scopes } }` and needs no connect code: its runs get `RunConnection.credentials` as a fresh `ProviderToken`. A system
that offers a kind of context source declares it in `sources` with `connect: { provider, scopes, tokenPaste? }`; every
source call carries the source's token as `request.connection`. Throw `ConnectionNeeded` when the service refuses a
token: the person is asked to sign in again. See [extending.md](extending.md#systems-that-offer-context-sources).
