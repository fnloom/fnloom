# fnloom: installing and running it

fnloom is a web-based agent harness: one **hub** that owns every model call, person, permission and record, and
**systems** that connect to it to add fns, types, resources and screens. It runs on your own computer; you
use it from a browser on that computer, or from a phone or another computer on the same network.

This page covers the desktop app, installing it from npm, starting it, signing in and installing the premade systems. For working on
fnloom itself (from a clone of the repository), see the README in the [repository](https://github.com/fnloom/fnloom).

## What you need

- **Node.js 22.21 or later** for the npm package; the desktop app brings its own (with npm; installed systems reach the network through the hub's proxy, which needs 22.21). Check with `node -v`.
- **A model provider.** An API key from [OpenAI](https://platform.openai.com/api-keys) (`OPENAI_API_KEY`),
  [Anthropic](https://console.anthropic.com/settings/keys) (`ANTHROPIC_API_KEY`), [Google AI
  Studio](https://aistudio.google.com/apikey) for Gemini (`GEMINI_API_KEY`) or [OpenRouter](https://openrouter.ai)
  (`OPENROUTER_API_KEY`, hundreds of models with one key); AWS Bedrock and a local [Ollama](https://ollama.com) work
  too. You can also add one after the first start. For Bedrock you need no key at all if the machine running the hub
  is already signed in to AWS with Bedrock access (`aws sso login`, `aws configure`, the `AWS_ACCESS_KEY_ID` and
  `AWS_SECRET_ACCESS_KEY` env vars, or the machine's own role on AWS): add Amazon Bedrock with *This machine's AWS
  login* and its region. To use a named AWS profile, start the hub with `AWS_PROFILE` set to it. Each add-provider
  form has a **Test** button that checks the details work before you save them.

## The desktop app

The desktop app is the same fnloom app in its own window, with nothing else to install: it carries its own Node.js
and runs your hub for you. Download it from the [fnloom releases](https://github.com/fnloom/fnloom/releases):

| Computer | File | Install |
|---|---|---|
| Windows 10 or 11 | `fnloom-Setup-<version>.exe` | Run it. It installs for you only (no administrator needed) and opens fnloom. |
| macOS 12 or later | `fnloom-<version>-mac-arm64.dmg` (Apple silicon: M1 and later) or `fnloom-<version>-mac-x64.dmg` (Intel) | Open it and drag fnloom to Applications. |
| Linux (x64) | `fnloom-<version>-linux-x64.AppImage` or `fnloom-<version>-linux-x64.deb` | Make the AppImage executable (`chmod +x`) and run it, or `sudo apt install ./fnloom-<version>-linux-x64.deb`. |

When an installer isn't signed yet, your computer warns you once: on Windows choose **More info › Run anyway**; on
macOS right-click fnloom in Applications and choose **Open**.

**On the first start it asks which hub to use:**

- **This computer.** It starts your own hub here (the same hub `fnloom start` runs), signs you in, and opens it. The
  hub keeps its data in the usual place (`~/.fnloom`, or `FNLOOM_DATA`; a hub a version before 0.8.0 made in
  `~/.harness` keeps using that folder), so the desktop app and the `fnloom`
  command share one hub. If that hub is already running from a terminal, the app opens it instead of starting a
  second one. Before its first start it asks which folder the fs system should work in (`Documents/fnloom` unless
  you choose another); change it (and the data folder) later on the start page. It listens on a free port of its own (never 4300 to 4351, which `fnloom start` uses), the same one each time,
  and phones on your network can use it as they would `fnloom start`'s (turn that off on the start page).
- **Another hub.** Type its address (`https://hub.example.com`, `192.168.1.20:4300`) and sign in with that hub's
  account. The app remembers every hub you connect to; a hub with its own certificate authority asks once whether to
  trust its certificate.

It opens the same hub next time. **File › Switch hub** (Ctrl+Shift+H, Cmd+Shift+H on a Mac) goes back to the start
page.

**The tray icon** (the menu bar on a Mac) opens fnloom, starts or stops this computer's hub, switches hub, turns
**Keep hub running in the background** and **Launch at login** on or off (fnloom then starts in the tray, with your
hub running), and quits. Closing the window keeps fnloom and its hub running in the tray; **Quit fnloom** stops the
hub the app started and everything it started.

### Keep your hub running in the background

With **Keep my hub running in the background** on, your hub runs on its own, without the app: it keeps running when
you quit fnloom, starts when you sign in to this computer, and starts again if it stops by itself. So phones and other
computers can use your hub whenever this computer is on. The Windows installer asks on a page of its own (on unless
you untick it); on a Mac or Linux the start page asks the first time. Change it any time with the checkbox on the
start page (the **This computer** card) or in the tray menu. No administrator rights are needed on any of them.
Turned on before the hub's first start, it first asks which folder the fs system should work in, as starting does.

While it is on, the app doesn't start a hub of its own: it opens the one running in the background, and the start
page says **Running in the background**. **Start**, **Stop** and **Restart** there (and in the tray) control the
background hub; **Stop** stops it until you start it again or next sign in. It runs with the same port, data folder,
fs folder and network choice as the app; a change to those applies the next time it starts (**Restart**). Its output
goes to the same log (**Help › Show the hub's log**). Turning it off stops the hub, removes the background service,
and the app runs the hub itself again.

What it is on each computer, all for you only:

| Computer | The background service |
|---|---|
| Windows | A Task Scheduler task named `fnloom-hub` that runs at your sign-in, with no window, and is restarted if it fails. Uninstalling fnloom removes it. |
| macOS | A LaunchAgent, `~/Library/LaunchAgents/com.fnloom.hub.plist`, kept running unless it was asked to stop. |
| Linux | A systemd user service, `~/.config/systemd/user/fnloom-hub.service`, restarted if it fails. To have it run before you sign in (after a restart, say), run `loginctl enable-linger` once. Without systemd, an autostart entry (`~/.config/autostart/fnloom-hub.desktop`) starts it when you sign in. |

The service runs the Node.js and fnloom inside the installed app (or a newer version an update from **Settings ›
Updates** put in your data folder), so it keeps working through updates: an update stops it while the files are
replaced and starts it again after, and the app registers it again if the app moved.
On a Mac or Linux, turn it off in the app before you delete the app.

**Notifications** that need you (an approval, a question, a finished run) show as your computer's notifications while
the fnloom window isn't in front; click one to go straight to it.

**Links:** `fnloom://open/<page>` opens a page of the hub the app shows (`fnloom://open/chat`), and
`fnloom://connect?url=<hub address>` offers to connect to a hub.

**Updates:** a signed copy (and the Linux AppImage) checks the releases every few hours, downloads a new version in the
background and installs it when you quit (or at once, from the tray). An unsigned Windows or Mac copy doesn't update
itself, nor does the `.deb`: download the new one and install it over the old one. Your settings and data stay.

**The hub's log** is under **Help › Show the hub's log**; the app's own settings are in its profile folder
(`%APPDATA%\fnloom` on Windows, `~/Library/Application Support/fnloom` on a Mac, `~/.config/fnloom` on Linux).
Uninstalling the app leaves your hub's data folder alone.

## Install from npm

```sh
npm install -g fnloom
```

This puts the `fnloom` command on your PATH. To keep it inside one folder instead, run
`npm install fnloom` there and use `npx fnloom …` in place of `fnloom …`.

The package carries the hub, the app, the command line and the lightweight premade systems. The heavier systems
(database, web, claude, artifacts, images) come as small packages inside it whose own dependencies (the SQLite driver
built for your machine, puppeteer and the Chrome it downloads, the Claude Agent SDK, the document and picture
libraries) are fetched only when you install that system (see
[Premade systems](#premade-systems)).

## Start it

Open a terminal in the folder you want the agent to work with (the **fs** system serves that folder's files to it),
then:

```sh
fnloom start
```

It starts the hub, the app and the lightweight premade systems (fs, input, code, schedule and api). On the first
start it makes the admin account and prints everything you need:

```text
fnloom is running.
  Open:      http://127.0.0.1:4300
  Or:        http://192.168.1.20:4300   (a phone on this network: https://192.168.1.20:4300, see Settings > App)
  Sign in:   admin@fnloom.local
  Password:  Zq3…   (saved in /home/you/.fnloom/admin.json)
  fs serves: /home/you/projects
```

Open the address, sign in with that email and password, and add a model provider under **Admin › Models › Add provider** (or
set `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY` or `OPENROUTER_API_KEY` before the first start, and the hub
configures that provider itself). Ctrl+C stops everything;
`fnloom start` again picks up where it left off.

**The systems are live.** A system that connects for the first time is normally *installed, not live*: nothing it
offers reaches the chat until an admin has looked at what it adds (Admin › Systems › Review and go live). The premade
systems `fnloom start` runs, and the ones you install by name with `fnloom system install <name>`, are put live for
you, since you just asked for them. Systems from anywhere else (a folder, a zip, npm, or one the chat wrote) still wait
for your review.

| Option | Setting | Default | What it is |
|---|---|---|---|
| `--port <n>` | `FNLOOM_PORT` | 4300 | the hub and the web app it serves (http and https on the same port) |
| `--data <dir>` | `FNLOOM_DATA` | `~/.fnloom` (`~/.harness` when a version before 0.8.0 made only that one) | the database, files, keys, logs and installed systems |
| `--root <dir>` | `FNLOOM_DEV_ROOT` | the folder you start in | the folder the fs system serves |
| | `FNLOOM_DEV_INDEX` | `none` | how much of that folder is indexed for search when fs is first set up: `all` (every file, kept current), `on-read` (a file once something reads it) or `none`. Indexing is opt-in: turn it on later in Admin › Systems › fs (the root's Index) |
| `--systems <list>` | `FNLOOM_DEV_ONLY` | see below | what to run: `hub` plus lightweight system names (`fs`, `input`, `code`, `schedule`, `api`, `widgets`, `calendar`, `outlook`); `--systems hub` runs no systems. The heavy ones (database, web, claude) are installed instead, and then start with the hub |
| | `FNLOOM_ADMIN_EMAIL`, `FNLOOM_ADMIN_PASSWORD` | made on the first start | your own admin account instead of the generated one (set before the first start) |
| | `OPENAI_API_KEY` | none | configures the OpenAI provider on the first start |
| | `ANTHROPIC_API_KEY` | none | configures the Anthropic provider (Claude) on the first start |
| | `GEMINI_API_KEY` (or `GOOGLE_API_KEY`) | none | configures the Google provider (Gemini, with a key from Google AI Studio) on the first start |
| | `OPENROUTER_API_KEY` | none | configures the OpenRouter provider on the first start |
| | `FNLOOM_DEFAULT_MODEL` | `openrouter/auto` | the chat agent's model until an admin picks one |
| | `FNLOOM_DICTATION_MODEL` | none: the browser's speech recognition | the model the composer's mic uses, e.g. `gpt-live-transcribe` on OpenAI (its text shows while you speak) |
| | `FNLOOM_TRANSCRIBE_MODEL` | none | the model audio resources and recordings are transcribed with, e.g. `gpt-transcribe` on OpenAI |
| | `FNLOOM_DECIDE_MODEL` | none | the decision model (fast typed yes/no and choice answers), e.g. `typesafe/jev-1.14` on OpenRouter; used for duplicate checks, suggestions and plans |
| | `FNLOOM_PLAN_MODEL` | none | the model plans (`hub/plan`) write their questions and options with, e.g. `anthropic/claude-haiku-5.5` |
| | `FNLOOM_METADATA_MODEL` | the decision model if it can write text, else the chat model | the model that fills in each context item's question, when and the rest |
| | `FNLOOM_EMBEDDER_DOCUMENT`, `FNLOOM_EMBEDDER_QUERY` | `ollama/embeddinggemma:latest` (both) | the embedding models for what is stored and for searches (`<system or provider>/<model>`): by default EmbeddingGemma on the ollama system, once Search meaning › *Set up local search* has installed it (search is by words alone until then); an admin changes them under **Search meaning** |

Each of these is only the starting choice: an admin can change any of them under **Admin › Models › Roles**, which
also shows which fallback a role is using and why. Roles with no setting of their own here borrow another's model: the
**Chat suggestions** role (the short replies offered after each answer, switched on in **Settings › Hub › Chat
suggestions**, off by default) uses the chat model until one is set.

Settings can be in the environment or in a `.env` file in the folder you start in. Every other hub setting is listed
in `.env.example` in the repository.

`admin.json` in the data folder is readable only by you; it is how `fnloom system install` and the other hub
commands sign in to the hub `fnloom start` runs, without being told how. Keep it private, as you would the data
folder itself. Changing the password in **Settings › Account** updates it too.

**Lost the password?** `fnloom reset-password` makes a new one for the hub's owner and prints it (`--email <email>` for
someone else, `--password -` to give your own on stdin, `--data <dir>` for another data folder). It signs out every
device that account was signed in on and updates `admin.json`; the hub can keep running. See
[Your password and signed-in devices](using.md#your-password-and-signed-in-devices).

### Workers

Heavy work (converting a large spreadsheet, PDF or Word file, reading the pages of a scanned PDF, packing and
unpacking systems, hashing big files, cutting long texts into sections) runs in **worker processes**, so chats and
pages keep answering meanwhile. `fnloom start` (and so the desktop app) keeps two of them beside the hub, or one on a
machine with 4 cores or fewer. If no worker answers, the hub does the work itself,
except that Word, Excel and PDF files are always read outside the hub's own process: then each in a short-lived process
of its own.

- **They outlast hub restarts, and nothing more.** The launcher owns them, so a hub restart or an update doesn't end
  them; a worker in the middle of a task keeps going and hands its result to the hub that comes back, so the task
  isn't run twice. If the launcher itself goes away, however it went, its workers end too.
- **Limited access.** Each worker runs under Node's permission model (with Node 22.18 or later): it can read fnloom's
  own code and the files of the tasks it is given, write nothing, and start no programs. A hostile file people add
  can crash a worker, never the hub. Admin › Workers marks them "Limited access". That is the boundary: fnloom's
  folder is readable whole, so keep secrets and the data folder out of it (an installed fnloom keeps its data in
  `~/.fnloom`; a source checkout's `.env` and `.harness` folder sit inside it). A file handed by path must be in the content folder by its
  name; the content folder is the hub's own, so nothing in it links out.
- **Full access, said.** A worker started on an older Node, in watch mode, on a pinned runtime, or with
  `FNLOOM_WORKER_SANDBOX=off` runs without the permission model: the launcher says so as it starts them
  (`workers.sandbox.off`), and Admin › Workers marks each such worker "Full access".
- **Admin › Workers** lists the workers (on this machine and on others), each pool's queue, the tasks that failed for
  good (with **Try again**), how responsive the hub has been and what held it up when something did. Its switch turns
  workers off for the hub: the workers on this machine end, and the hub does the work itself. **Pause** on a pool keeps
  its tasks waiting (someone waiting on one has it done by the hub instead); nothing is lost.
- **Run one yourself:** `fnloom worker --local` runs one more worker for the hub on this machine (`--data` and
  `--port` as you gave `fnloom start`).

#### Workers on other machines

Another computer can do this hub's heavy work: a desktop with a lot of cores or a GPU serving a laptop's hub, a spare
machine, or a cluster's worker pods.

1. Under **Admin › Workers › Other machines**, choose **Add a worker**, give it a name and a pool (`cpu` is the hub's
   own heavy work), and make the token. It is shown once, with the command to run.
2. On the other machine (with fnloom installed, or `npx`):

   ```sh
   npx fnloom worker --hub https://your-hub:4300 --join <token>
   ```

   A one-time token can be joined with for 24 hours, and is spent as the worker joins: the worker signs its join with
   a key it makes, keeps that key in `~/.fnloom-worker` (`--home`), and proves itself with it from then on. A token
   made **for many machines** is sent each time instead and never expires (use it for a cluster, and keep it secret).
3. It shows under Admin › Workers as a remote worker. **Remove** lets a machine go; **Revoke** a token lets every
   worker that uses it go. A pool token from `FNLOOM_WORKER_POOL_TOKENS` can be revoked there too: its workers go,
   and it is refused until the setting holds a new one.

The worker's key file, `worker-key.json` in its home, holds its private key unencrypted, readable by its user alone
(mode 600 on Linux and macOS). On Windows that is the folder's access list: keep the home in the worker's user profile
(the default), where other users can't read it. Anyone who reads the file can connect as that worker until you
**Remove** it.

A remote worker can lease work, report progress, hand back results and read the inputs of its own tasks: nothing
else of the hub (no chats, runs, store, settings or secrets). Use the hub's https address so the connection is
encrypted (`--ca <file>` trusts a certificate of your own). If the network drops, the worker reconnects and carries on
with what it was running (`FNLOOM_WORKER_RECONNECT_GRACE`); if it stays away longer, its tasks are tried again on
another worker. `fnloom worker` options: `--pool`, `--labels`, `--slots` (tasks at once), `--id`, `--health-port`
(answers `/healthz` and `/readyz`). Ctrl+C (or SIGTERM) finishes what it runs before it stops (`FNLOOM_WORKER_DRAIN`).

| Setting | Default | What it is |
|---|---|---|
| `FNLOOM_WORKERS` | `auto` | `off` starts no workers: the hub does that work itself (Word, Excel and PDF files are still read in processes of their own) |
| `FNLOOM_WORKERS_LOCAL` | 2 (1 with 4 cores or fewer) | how many worker processes `fnloom start` keeps |
| `FNLOOM_WORKER_MEMORY` | 2048 | the most memory one worker may use, in megabytes; a file that needs more ends the worker, not the hub |
| `FNLOOM_WORKER_SANDBOX` | `on` | `off` runs local workers without Node's permission model |
| `FNLOOM_WORKERS_REMOTE` | `on` | `off`: no other machine may join as a worker |
| `FNLOOM_WORKER_POOL_TOKENS` | (none) | reusable tokens for pools, as `cpu=<token>,gpu=<token>` (at least 32 characters each), for workers you start from your own tooling |
| `FNLOOM_WORKERS_METRICS_TOKEN` | (none) | turns on `/internal/workers/depth?pool=<name>` and `/internal/workers/metrics` (Prometheus text) for an autoscaler, read with `Authorization: Bearer <token>` |
| `FNLOOM_LOOP_HELD` | 100 | the hub logs (and Admin › Workers lists) each time something held it longer than this many milliseconds |
| `FNLOOM_LOG_KEEP` | 7 | days the hub's log and each system's output (its **Output** tab) are kept |
| `FNLOOM_MODEL_CALLS_KEEP` | 90 | days a chat model call's whole prompt and answer are kept (**What it saw** and **Answer** in Admin › LLM calls and a chat's run tree); after that an hourly sweep removes both and keeps the call's tokens, cost and timing. `0` keeps them for good. The database file doesn't shrink by itself: the space is reused for what comes next |
| `FNLOOM_SYSTEM_LOG_MAX` | 104857600 | the most bytes of output kept for one system; its oldest go first |
| `FNLOOM_LOOP_PROFILE` | `off` | `on`: a sampling profiler runs in the hub, and each `hub.loop.held` is followed by `hub.loop.profile` naming the functions that held it; costs a few percent of the hub's CPU |
| `FNLOOM_VECTOR_THREAD` | `true` | searches by meaning, on the hub's database and in the stores it keeps for systems, run on a thread of their own |
| `FNLOOM_READ_THREAD` | `true` | data queries, and the reads of the stores the hub keeps for systems, run on a thread of their own, so a long one never holds the hub and is stopped at its time limit |

**GPU models that start and stop as needed.** Under Admin › Workers › GPU models, list the models your GPU workers
serve (`provider/model`). While none of them is running, a call to one waits and the chat says "Starting a GPU worker,
usually 2–5 minutes", up to the longest wait you set (5 minutes unless you change it). After that, the call goes to the
fallback model, if you set one and the model policy allows it, and so do the calls after it until a GPU worker answers
again; background work just waits.

**What compute costs.** Under Admin › Workers › What compute costs, a price per CPU hour and per GPU hour makes each
task workers do for someone a line of spend, like a model call: their budgets count it, and Activity shows it. CPU work
is priced by the processor time it used, GPU work (pools named `gpu`, `gpu-…`) by how long it ran. Unset, compute is
not counted.

**Extra copies of a system for its heavy calls.** A system whose contract routes a fn to replicas
(`routing: { to: 'replicas' }`, for stateless heavy work such as rendering) can run extra copies started with
`FNLOOM_SYSTEM_ROLE=worker` and an instance name of their own (`FNLOOM_INSTANCE=render-2`), here or on another
machine, paired like any instance. Those calls go to the least busy copy; nothing else is sent to them, and with none
connected the calls go to the system as before. The premade systems route their heaviest calls this way: drawing
and exporting artifacts, transforming pictures, and taking pictures of web pages. For an installed system, Admin ›
Workers › Extra copies of systems keeps as many copies as you ask for (each paired, given the system's settings, and
upgraded with it); `fnloom start` runs copies of premade systems with `FNLOOM_SYSTEM_REPLICAS` (`web=2,artifacts=2`).
A copy reads the system's store but never changes it.

The rest (`FNLOOM_WORKER_*`) are in `.env.example`.

### Model pools

When two or more instances of one system serve the same model at the same build (the ollama system on your desk and
again on a machine with a GPU, both with `qwen3:8b` pulled, so the same digest), the hub treats them as one model.
Chats, decisions and picture descriptions that use it are spread over the instances, the least busy first (a slow
instance gets fewer), and a call that fails on one instance, or finds it disconnected, moves to another before
anything has come back. The instance that failed is left out for a while (2 seconds, doubling up to a minute), then
tried again with one call. Embedding models pool the same way for search.

To set one up, add the ollama system again for the second machine (an instance in `url` mode pointing at that
machine's Ollama works) and pull the same model there. **Admin › Models › Pools** lists each pool, the roles that use
it, and each instance with its calls running and answered, how long a call takes there, and whether it is left out.

| Setting | Default | What it is |
|---|---|---|
| `FNLOOM_MODEL_POOL_BACKOFF` | 2000 | how long (ms) an instance whose call failed is left out before it is tried again |
| `FNLOOM_MODEL_POOL_BACKOFF_MOST` | 60000 | the longest (ms) an instance that keeps failing is left out |

Model calls waiting on the queue carry the model they are for, so the hub can count them per model (what a cluster
scales model servers on).

## Use it on your phone

The hub listens on every network address of the computer, and answers https on the same port with a certificate from
its own small certificate authority. To install the app on a phone (and get notifications), open **Settings › App ›
Use it on your phone** on the computer: it shows a QR code to download that authority, the steps to trust it on
iPhone or Android, and a QR code for the hub's https address. After that, open the address on the phone and choose
**Install app** (Android) or **Share › Add to Home Screen** (iPhone). An admin can tap **Sign in on my phone** first:
the QR code then signs the phone in as them, with no password to type: the phone asks "Sign in as … on this device?"
first. That link works once, for two minutes, and a new one replaces it.

The links always name the port other devices reach the hub on (with `fnloom start`, its front door's `FNLOOM_PORT`).
A hub kept to this computer (`FNLOOM_HOST=127.0.0.1`, or the desktop app with "Phones and other computers on this
network can use it" off) lists no link and says how to let other devices connect. On Windows, the desktop app's start
page checks Windows Firewall: when it would block phones from the hub, **Allow through Windows Firewall** adds a rule for
the hub's Node.js on its TCP port only, on private and work networks (Windows asks for permission once). The Windows
installer offers the same on a page of its own, **Let phones and other devices on my network connect** (off unless you
tick it; the installer needs no administrator rights, so Windows asks for permission when the hub first runs, and not
at all when the firewall already lets it in). When its port is taken by another program or another hub, the app's
hub moves to the next free one and the start page says so: phones need the new address, and the app moves its
firewall rule to the new port (Windows asks again). Uninstalling removes the rule (Windows asks for permission when
there is one). Opened on a phone over plain http, the card checks whether the phone trusts the
hub's certificate yet and says to install it first, or links the secure address. Connecting Google, Microsoft and the
other providers from the phone needs none of this: choose **Sign in with a code** ([connect.md](connect.md#sign-in-with-a-code)),
which signs in on fnloom.com and never opens the hub's secure address.

A real certificate works too. Set `FNLOOM_TLS_CERT` and `FNLOOM_TLS_KEY` to PEM files and the hub serves them (it
reads them again when they change) instead of its own authority. For example `tailscale cert <machine>.<tailnet>.ts.net`
gives a certificate every device already trusts (set `FNLOOM_URL` to that https address), and `mkcert` covers a LAN
(`mkcert -install`, then `mkcert <lan-ip> <name> localhost`; each phone installs mkcert's root). A reverse proxy in
front (Caddy: `fnloom.example.com { reverse_proxy 127.0.0.1:4300 }`) works as well, and then the hub needs no
certificate. The hub compresses what it sends itself (brotli, or gzip on plain http), so a proxy needn't; one that
does should pass the browser's `Accept-Encoding` through and leave answers the hub already compressed alone.
When `FNLOOM_URL` is https with the hub's own authority or mkcert, set `NODE_EXTRA_CA_CERTS` to the
authority's file so the systems the hub starts trust it. Settings › Hub › Secure address (or `FNLOOM_HTTPS`) turns
https off.

Inbound webhooks (GitHub, Stripe and other services calling the hub, see [using.md](using.md#let-outside-services-start-your-hooks-webhooks))
need the hub reachable from the internet: a public address, a reverse proxy or a tunnel (Cloudflare Tunnel, Tailscale
Funnel, ngrok). Set `FNLOOM_PUBLIC_URL` to that address so the webhook URLs the hub hands out use it. Only
`/hooks/in/` needs to be reachable from outside; a proxy can forward just that path.

## Premade systems

fnloom comes with these systems. `fnloom start` runs the lightweight ones in the first group (they need
nothing beyond what the hub already has); install the others when you want them. The heavy ones (database, web,
claude, artifacts and images) fetch their own dependencies when you install them, into that system's folder in the data folder, so a
machine that never installs web never downloads puppeteer's Chrome. `fnloom system available` prints the same list.

| System | Started by `fnloom start` | What it adds |
|---|---|---|
| `fs` | always | files and folders as resources; read, write, search, and shell commands with approval |
| `input` | always | forms the agent asks you to fill in |
| `code` | always | fns written as small programs that call other fns |
| `schedule` | always | fns that run on a schedule (every day at 9, once next Friday) |
| `api` | always | fns that call web APIs, written from a service's OpenAPI document |
| `google-calendar` | always (`--systems` name `calendar`) | each person's own Google Calendar |
| `outlook-calendar` | always (`--systems` name `outlook`) | each person's own Outlook calendar (Microsoft 365 or Outlook.com) |
| `database` | no: install it (brings `widgets`; fetches the SQLite driver built for your machine) | SQL databases (SQLite, Postgres, SQL Server): tables as types, kept queries as fns |
| `widgets` | no: comes with `database` | charts and tables drawn from database queries, saved as widgets |
| `web` | no: install it (fetches puppeteer and its Chrome) | web search ([Tavily](https://tavily.com)), page reading and site crawls |
| `claude` | no: install it (fetches the Claude Agent SDK) | Claude Code sessions on this machine, managed from fnloom |
| `artifacts` | no: install it (brings `widgets`; fetches its document libraries) | documents, diagrams, sheets, decks and web pages kept with versions, exported to PDF, Word, Excel, PowerPoint and more; with `web` installed too it draws every kind of Mermaid diagram |
| `images` | no: install it (fetches its picture library) | makes and edits pictures with the image model an admin picks (**Admin › Models › Roles**); without one, only crop, resize, convert and marks work |
| `mcp` | no: add servers in the app | MCP servers' tools as fns, prompts as commands |
| `ollama` | no: Admin › Models › Roles › Search meaning adds it (or install it) | runs (or talks to) Ollama and offers its models; sets up local search |

### Installing one

With `fnloom start` running, in another terminal:

```sh
fnloom system install <name> [--config <file.json>]
```

`<name>` is a premade system's name from the table. The hub installs it from the copy that came with fnloom
(for database, web, claude, artifacts and images it also runs `npm install` of their own dependencies into the system's folder, which
takes a minute), pairs it, gives it the config, starts it, and starts it again every time the hub starts. The command waits until it
has connected and says so. If the hub runs on another port or keeps its data somewhere else, say so:
`--hub http://127.0.0.1:4620` and `FNLOOM_DATA=<the data folder>` (that is where it finds `admin.json`). It then
puts the system live and says so.

A system that needs config and was installed without it connects and waits: fill its config on its page in the app
(**Admin › Systems › <name>**) instead. Manage installed systems with `fnloom system list`, `fnloom system stop <name>`,
`fnloom system start <name>` and `fnloom system uninstall <name>`, or on the same page.

The config each one takes:

- **schedule**: nothing (it starts with `fnloom start`). Its limits (schedules per person, firings per day, the
  shortest gap between firings) all have defaults; change them on its page in the app. Its timer (what it knows of
  each schedule, its recent firings, and the queue of firings coming next) is in its store: a SQLite file in its data
  folder (`store/store.db`) unless its store was put on the hub or in Postgres or SQL Server. An older version kept
  these in `schedule.db` in the same folder; the first start with the store brings that file's schedules, firings and
  queued firings in and renames it `schedule.db.imported`, which you can delete once schedules run as before.
- **fs**: nothing (it starts with `fnloom start`, serving the folder it started in, or `--root`, as one root named
  after that folder, or `files` for a drive's root; a data folder made before keeps its root's name). Its undo snapshots
  (the copy of a file taken before each write, edit or remove) stay files in its data folder (`snapshots/`), pruned by
  its `snapshots` limits; their index (which file each copy was of, and when) is in its store, like schedule's. An
  older version's `snapshots/index.json` is brought in on the first start and renamed `index.json.imported`.
  To see a machine on the **Machines** page (and let the agent read it with `fs/metrics_read`), tick
  `metrics.record` in that fs instance's config: it then records CPU, memory, drives, network, disk and GPU into its
  store (written once a minute; `metrics.syncEvery` changes that), off until an admin turns it on.
- **database**: one instance per database; the first install also installs **widgets** (charts and tables over its
  queries) when the hub doesn't have it. Installing widgets on its own works too, and says it wants database. For a
  new SQLite file in the system's data folder:

  ```json
  {
    "label": "My database",
    "connection": { "kind": "sqlite-new", "path": "my.db" },
    "data": "read-write",
    "schema": "allowed",
    "enrich": { "on": false },
    "audience": { "visibility": "private", "with": [] }
  }
  ```

  `fnloom system install database --config database.json`. `data: "read-only"` and `schema: "none"` keep it from
  changing anything; `connection` can also be an existing SQLite file, Postgres or SQL Server (the system's page in
  the app has a form for every field). A SQL Server connection is encrypted, and the server's certificate is checked
  against the machine's trusted authorities unless the server is on the same machine (`localhost`). For a server whose
  certificate your own authority signed, give that authority's PEM file as `"caFile": "/etc/ssl/company-ca.pem"`;
  `"trustServerCertificate": true` takes any certificate as it is, which is only safe on a network you trust. Before
  this version any certificate was taken, so a remote server with a self-signed certificate needs one of the two
  after updating.
- **api**: nothing (it starts with `fnloom start`). Services are added in the app (**Admin › Systems › API services**, the api system's own page) or by
  asking the agent.
- **web**: a Tavily key for search, `fnloom system install web --config web.json` with `{ "tavilyKey": "tvly-…" }`
  (an installed system doesn't see the hub's environment, so `TAVILY_API_KEY` there doesn't reach it). Without one
  it installs and reads pages; search says it needs the key until you set it on its page in the app. Installing it fetches puppeteer into its folder, and puppeteer
  downloads the Chrome it drives into its own cache (`~/.cache/puppeteer`) unless one is there already.
- **google-calendar** and **outlook-calendar**: nothing. Each person connects their own calendar on its page (Calendar,
  Outlook Calendar), and the hub signs them in through fnloom.com (fnloom Connect: no public address and no OAuth app
  of your own needed; fnloom.com seals the tokens so only your hub can read them and keeps nothing; see
  [connect.md](connect.md)). To use your own OAuth app instead, an admin enters it in **Settings › Hub › Sign-in
  apps**, or `fnloom start` takes it from `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` and `MICROSOFT_CLIENT_ID` /
  `MICROSOFT_CLIENT_SECRET` (and `MICROSOFT_TENANT`), which become the hub's `FNLOOM_OAUTH_GOOGLE_*` and
  `FNLOOM_OAUTH_MICROSOFT_*` settings. Register `<hub>/connect/callback` as its redirect URI (Microsoft takes `http`
  only for `localhost`). For Google, a "Web application" client with the Calendar API on; for Microsoft, an Entra app
  for *Accounts in any organizational directory and personal Microsoft accounts* (or fewer, with `MICROSOFT_TENANT` to
  match), platform **Web**, the delegated Graph permissions `Calendars.ReadWrite`, `Calendars.Read.Shared`,
  `offline_access` and `User.Read`, and a client secret. Google's app asks for `calendar.calendarlist.readonly`,
  `calendar.events` and, for other people's free/busy, `calendar.events.freebusy` (`Calendars.Read.Shared` is likewise only for meeting times; see [connect.md](connect.md#the-calendars-scopes)). In an organization that limits which apps people may approve, an admin grants consent once.
  With `FNLOOM_CONNECT_SERVICE=off` and no app of your own, the calendar pages say they need setting up. All of
  Google Drive (a Pro source) and Gmail need your own Google app: fnloom.com never asks Google for their restricted
  scopes, so through it a Drive source reads only the files each person picks. Step by step, with what each Google
  system does either way: [connect.md, "Use your own Google app"](connect.md#use-your-own-google-app). Microsoft has
  no way for an app to give up one person's access, so disconnecting deletes fnloom's copy of the tokens; remove the
  app at myapps.microsoft.com (work or school) or account.live.com/consent/Manage (personal).
- **Search by meaning**, suggestions and plans (`hub/plan`) need an embedder: ollama with an embedding model
  (EmbeddingGemma by default), or an embedding model of a provider set up under **Models** (OpenAI `text-embedding-3-small`, Gemini, OpenRouter's embedding models: any whose
  vector size aeye knows), chosen under **Admin › Models › Roles › Search meaning** (`FNLOOM_EMBEDDER_DOCUMENT` and
  `FNLOOM_EMBEDDER_QUERY` are only the default, `ollama/embeddinggemma:latest`, until an admin chooses). Several Ollama instances serving the same model build
  share the work. **Local search with no service to run**: in Search meaning, *Add the Ollama system*, *Approve* it once
  it connects, then *Continue on the Ollama page*, which installs Ollama and EmbeddingGemma on this machine step by
  step, each change approved on the page. `fnloom start` doesn't start the ollama system on its own.
- **ollama**: an Ollama that already runs, `{ "server": { "mode": "url", "url": "http://127.0.0.1:11434" } }`, or
  one it installs and runs itself in its data folder once an admin approves:
  `{ "server": { "mode": "managed", "autoStart": false } }`. It asks to reach any host (its own server, GitHub's
  releases for the install, whichever server a `url` names), which you see when you approve it.
- **claude**: Claude Code signed in on this computer, and the folders its sessions may start in:
  `{ "folders": [{ "path": "/home/you/projects", "label": "projects" }] }`.
- **mcp**: nothing to install by hand: add each MCP server under **Admin › Systems › MCP servers** (the mcp system's own
  page, `/admin/s/mcp/servers`; stdio, HTTP or SSE), and the hub runs one instance of the mcp system for it.

### Running a system on another machine

`fnloom system install` asks the hub to run a system beside itself. To run one on your own computer instead, connected
to a hub somewhere else (a server, say), run it there:

```sh
fnloom system run fs --hub https://hub.example.com
```

A hub that runs on a server (`FNLOOM_RUNS_ON=server`; a desktop or `fnloom start` hub is `computer`, the default)
doesn't install systems that work with the computer they run on (`runsOn: "machine"` in their `system.json`: fs and
claude) from the marketplace: its install dialog and Browse systems page show them with this command, with the hub's
own URL filled in, to copy. `fnloom system install` and installing by name still put one beside the hub when an admin
means to.

It takes a premade system's name, a system folder or a package zip, like `system install`. A zip is unpacked once,
with the npm packages it needs; a later run of the same version starts straight away. It keeps its folders in
`~/.fnloom/remote/<hub>/<system>/<instance>/` (`state`, `data` and `cache`), or under `--data <dir>`. The state folder
keeps the key it paired with, so the next run reconnects without pairing again.

The first time, it has to pair:

- **With a code:** it prints a pairing code (and a QR code, on a terminal). An admin approves the pairing on the hub
  with that code.
- **With a token:** an admin makes a one-time pairing token on the hub, and you start it with `--token -` (the token on
  stdin) or `FNLOOM_PAIRING_TOKEN`. `--token <token>` works too, but other programs on the machine can see it.

Then, on the hub, an admin reviews what it adds and puts it live under **Admin › Systems**.

It runs until Ctrl+C (or SIGTERM, or the terminal closing). A system that hasn't stopped 10 seconds later is ended, and
a second Ctrl+C ends it at once. When the system asks to restart, it starts again, waiting a little longer each time;
after 10 restarts in 10 minutes it stops instead. It needs no terminal, so a service or a container can run it. `--instance <name>` runs another copy of a system that allows several.

It runs as you, with your access to the network and your files, like anything else you start on your computer. The
hub still decides what it may do there.

### A system's own store

Some systems keep a small database of their own (a **store**: schedule's timers, for one). Where it lives is chosen
when the system is installed: with the system (the default, a SQLite file in its data folder), on the hub (a file in
the hub's data folder, so it is in the hub's backups), or in a Postgres or SQL Server database you name, in a schema
of its own. **Admin › Systems › <name> › Storage** shows where it is, its size, tables and migrations, and its
backups; `fnloom system store <name>` shows the same.

**Moving it.** On the Storage panel, or:

```sh
fnloom system store move <name> --to hub
fnloom system store move <name> --to system
fnloom system store move <name> --to external --engine postgres --url - --schema <schema>   # the URL on stdin
```

(`--url` also reads `FNLOOM_STORE_URL`; a URL on the command line can be seen by other programs on the machine.)
While it moves, the system's work waits (each call up to two minutes). Runs still going get a minute to finish; if
some are still going after that, the move waits for you to cancel them or keep waiting (on the panel, or
`fnloom system store answer <name> cancel|wait`); `--cancel-runs` or `--keep-waiting` answers in advance. The old copy
is kept as a backup until you delete it on the panel. A move that fails part-way changes nothing: the store stays
where it was and the panel says why. The target must be empty, and a store with vectors needs a database that can
hold them (pgvector on Postgres, SQL Server 2025); the move is refused up front otherwise.

**Removing a system** asks whether to keep its store, and keeps it unless you say otherwise
(`fnloom system uninstall <name> --delete-store` deletes it). A kept store is listed as a backup, and installing the
same system (and instance) again with the same placement picks it up where it was. Deleting removes the hub's file or
the system's store folder. An external database is never dropped by the hub: its tables stay in their schema, for
you to drop when you want them gone.

You can also install a system from a folder (`fnloom system install ./my-system`), a package zip made by
`fnloom system pack`, or npm (`fnloom system install some-system@1.0.0`). `fnloom system new <name>` starts a new
one from the template.

### Where a system keeps its data

Some systems keep a small database of their own (a store): schedule's timers, say. When you install one you choose
where that store lives. Each instance of a system gets its own.

| Choice | What it means |
|---|---|
| **With the system** (the default) | A SQLite file in the system's own data folder, on the machine it runs on. Fast, and nothing to set up. It goes if the system's folder is deleted. |
| **On the hub** | A SQLite file in the hub's data folder (`<data>/stores/<system>/<instance>.db`), beside the hub's own data and in its backups. It stays if the system is removed or reinstalled. A system on another machine reaches it over the network. |
| **External database** | A Postgres or SQL Server database you run, in a schema you name. You look after it and its backups; the hub never drops it. |

In the app the install dialog, and the pairing page for a system that asks to pair, ask "Where should <system> keep
its data?" with **With the system** picked. For an external database you give the engine, the connection URL
(`postgres://user:password@host:5432/database`, `sqlserver://user:password@host:1433/database?encrypt=true`) and the
schema. The hub keeps the connection sealed as a secret and never shows it again.

From the command line:

```sh
fnloom system install <name> --store system            # the default
fnloom system install <name> --store hub
fnloom system install <name> --store external --store-engine postgres --store-url-env NOTES_DB --store-schema notes
```

`--store-url-env <VAR>` reads the connection URL from that environment variable. `--store-url <url>` works too, but
it puts the database password in your shell history, and the command warns about it.

Only some systems keep a store (database, for one, keeps none). For a system the hub already knows keeps none,
`--store hub` or `--store external` is refused; for one the hub hasn't seen yet, the install says
"<name> keeps no store of its own; --store was ignored" once the system connects.

The base install leaves out the Postgres and SQL Server drivers, to stay small. When you put a store in one of them
(at install, or by moving it there), the hub installs that database's driver (`pg`, or `tedious` and `tarn`) with npm
into `<data>/store-drivers` (`FNLOOM_STORE_DRIVERS_DIR`), once, and the systems it starts load it from there. This
needs the machine to reach the npm registry; if the install fails, the hub refuses the placement and says how to
install the driver by hand. A system installed from a package zip brings its own drivers.

A system whose store keeps vectors (for searching by meaning) needs an engine that can hold them: SQLite always
can; Postgres needs the pgvector extension (`CREATE EXTENSION vector`), and SQL Server needs SQL Server 2025 or
newer. The hub refuses an engine the system's store doesn't accept, and says why.

**Admin › Systems › <name> › Storage** shows where the store lives and on what engine, its size, each table's row
count, its state (preparing, migrating, ready, moving, or failed with the error), its migrations (applied with when,
pending, and the one that failed), and the snapshots taken before migrations ran. While a store isn't ready the hub
holds calls to the system for up to 2 minutes, and the panel says so.

## One person, and a hub that had several

fnloom is for one person: the account made at first start (the setup page, or `FNLOOM_ADMIN_EMAIL` and
`FNLOOM_ADMIN_PASSWORD`) is the hub's **owner**, and the only one who signs in. People and groups (up to 10 people),
shared chats and service accounts come with fnloom Pro; signing in through a company's provider (OpenID Connect) and
more than 10 people come with fnloom Enterprise. Where one of those would be, the app shows a short note on what it
does, and **Settings › Hub** lists all of them.

A hub that already has other people (from before fnloom became one-person, or from a Pro or Enterprise license that
ended) loses nothing when it starts this way:

- Their accounts, chats, memories, saved fns, Vault entries and everything they made are kept as they are.
- Only the owner signs in, until people are turned back on. Anyone else whose password is right is told the hub is for
  one person. Their sign-ins end when the hub starts (and at once when an Enterprise license runs out while it runs):
  their pages stop working and their hub MCPs run nothing. Sign-in through a provider is gone with the provider
  settings (`FNLOOM_SSO_PROVIDERS` is read only by Enterprise).
- The hub never names them to you or your agents: lists of people (and of groups) show only you.
- The owner is kept from the first start (a hub from before keeps the account it would have picked: the first one
  given a password). If the owner's account was turned off, the hub turns it back on at start, since nothing else could.
- The hub logs `people.one-person` at start, and the admin area shows a banner saying how many other people the hub
  keeps.
- New rules can't name the other people or their groups (budgets, policies, sharing, context group rules); rules that
  already name them stay, and keep their effect when Enterprise turns people back on.

To have them back, enter a fnloom Pro or Enterprise license and install what it comes with (below): they sign in
again as before.

## Your license (fnloom Pro and Enterprise)

**Settings › License** (admins; the owner on a personal hub) is where a license goes: paste it, or **Choose its file**.
The page shows who it is for, its edition, how many people it covers and when its updates end, and whether it checks
out (Good, Ended, Not accepted, or Taken back). The license is kept in the data folder (`extensions/license.json`),
so it outlasts restarts and updates.

**See what it comes with** asks the license's issuer what goes with it; installing downloads it, checks it against
the issuer's signature and its checksum, keeps it in the data folder (`extensions/packages/`) and starts the hub again
so it loads (the page follows the restart). A hub that can't start itself again (one not run by `fnloom start` or the
desktop app) says so: stop it and start it again by hand. A version of fnloom newer than the license's updates runs
without what the license brings until the license is renewed.

Once a day while online the hub fetches the issuer's signed list of licenses taken back (refunded); that request sends
nothing about your hub or its license, and offline everything keeps working with the last list it had.

| Setting | Default | What it is |
|---|---|---|
| `FNLOOM_LICENSE_SERVICE` | `https://fnloom.com/api/pro` | where the hub asks for what a license comes with, and for the list of licenses taken back |
| `FNLOOM_LICENSE_KEYS` | none | more license issuers to trust (their public keys, comma-separated); trust one only as fully as fnloom.com |
| `FNLOOM_LICENSE_REVOCATIONS` | `true` | `false` never fetches the list of licenses taken back |

## Backing up and restoring

A backup holds everything your hub needs to start again, on this computer or another one: its database (chats, runs,
context, records, settings, people), its keys (`keys.json`, which open the Vault and the secrets saved in it), uploaded
files, installed systems, the stores of systems placed on the hub, and the rest of the data folder (its certificates,
licensed extensions, workers, and what systems keep on this computer). It leaves out what fnloom makes again or doesn't
need: logs, downloaded updates and runtimes, the copies made before updates, and other backups.

- **Back up while it runs.** In the app: **Settings › Updates › Backups**, **Back up now** (admins; the owner on a
  personal hub). From a terminal: `fnloom backup`. fnloom keeps working meanwhile: the database and each store are
  copied as they were at one moment, beside what is being written, and the page (or the terminal) shows how far it has
  got. Each backup is a folder `fnloom-backup-<time>` in `backups` in your data folder (`FNLOOM_BACKUP_DIR` puts them
  elsewhere: another disk keeps them safe from this one failing). The newest 5 are kept (`FNLOOM_HUB_BACKUP_KEEP`).
  `fnloom backup --to <folder>` also copies the new one into a folder of your own when the hub runs on this computer.
- **Seal the keys.** A backup with the keys in it opens your Vault for whoever has it. Turn on **Seal the keys with a
  passphrase** (or `fnloom backup --passphrase -`, which reads it from the terminal's input, or set
  `FNLOOM_BACKUP_PASSPHRASE`), and the keys are sealed with it: putting the backup back then needs the passphrase,
  and without it the secrets saved in the Vault can't be opened. Keys you give fnloom in its environment
  (`FNLOOM_SECRET_KEY` and the like) aren't in a backup: keep them with it yourself.
- **A stopped hub.** `fnloom backup --data <folder>` backs up a data folder directly, with no hub running.
- **Put one back.** Stop fnloom, then `fnloom restore <backup folder>` (`--data <folder>` for a data folder other
  than `~/.fnloom`; `--passphrase -` for a sealed one), and start fnloom again. Before it changes anything it checks
  every file against the backup's checksums, that this version of fnloom can read its data, that the passphrase opens
  its keys, and that no hub is running on the folder. What is there now is moved aside (`hub.sqlite.replaced-<time>`,
  `files.replaced-<time>`, ...), never deleted: remove it once the restored hub works. A backup from an older version
  is updated when the hub starts, as any update is (a copy of the database is made first). One from a newer version is
  put back only if this version can read its data; otherwise it says which version to install.
- A hub whose database is Postgres (fnloom Enterprise) backs up everything else; the database is backed up by your own
  database backups, and the page says so.

| Setting | Default | What it is |
|---|---|---|
| `FNLOOM_BACKUP_DIR` | `<data>/backups` | where whole-hub backups go |
| `FNLOOM_HUB_BACKUP_KEEP` | `5` | how many of them the hub keeps; it removes older ones it made after each new one |
| `FNLOOM_BACKUP_PASSPHRASE` | none | for `fnloom backup` and `fnloom restore`: the passphrase that seals and opens the keys |

## Updating and removing

- Update from the app: **Settings › Updates** (admins; the owner on a personal hub). fnloom checks fnloom.com for new
  versions every few hours (it sends nothing about your hub; switch it off there) and tells you in your inbox when one
  is ready. The page shows what's new and what the update needs: a short stop, changes to your data, things to do.
  **Check compatibility** runs the new version's own check against your data, systems and computer (read-only, a few
  seconds). **Install now** downloads it, checks it against fnloom's signature and its checksums (nothing runs from a
  file that fails), makes a copy of your data, lets what is running finish (up to an hour; the page lists it, and you
  can stop any of it), then stops fnloom, starts the new version and comes back by itself. If the new version doesn't
  start, the old one starts again and nothing is lost. If an update asks you something, the question waits on the page
  and in your inbox. An update whose installer reads or changes your data directly says so and why, and installs only
  with **Allow and install now**. **Go back** returns to the version before, unless the update changed your data in a
  way the version before can't read: then the page says so and offers **Restore backup**: it shows what was made since
  the copy, puts the copy back (the data as it is now is kept beside it, not deleted) and starts the version before.
  **Install updates automatically** (off until you turn it on) installs new versions by itself: when you're not using
  fnloom, as soon as they're ready, or only during the quiet hours you choose (2:00–5:00 by default, in the hub's time
  zone unless you pick one for them); an update that
  needs a short stop or reloads open windows waits for the quiet hours. It waits for you, and tells you why in your
  inbox, when the check warns or blocks, something needs doing first, the installer asks for more than usual or asks you
  something, or the update changes your data (unless **Updates that change data** is set to install them too; a copy is
  always made first). **Beta versions** gets versions before they are released to everyone. A hub that can't reach
  fnloom.com can check a mirror instead (`FNLOOM_UPDATES_URL`, an internal web server or a `file:///` folder with the
  same layout; every file is still checked against the release keys). `fnloom updates mirror --to <folder>
  [--platforms linux-x64,win32-x64] [--since <version>]` fills such a folder, checking every file first. Installing
  from the app needs the hub to run under `fnloom start` or the desktop app; `fnloom update
  [status|check|install|rollback|restore]` does the same from a terminal.
  The new version is kept in `runtimes` in your data folder, and `fnloom start`, the `fnloom` command and the desktop
  app run it from then on, until you install a newer fnloom yourself (`npm install -g`, or an update of the app): the
  newer of the two always runs.
- Check a system you made against a release before it comes out: `fnloom system check --against <version> [folder]`
  (`--json` for CI; exit code 1 when it wouldn't work, 2 for warnings with `--strict`).
- Update by hand: stop it (Ctrl+C), `npm install -g fnloom@latest`, start it again. Your data folder stays as it is.
  A version updated from the app stays in use only while it is newer than the one you installed.
- Copies before updates: the first time a new version starts, fnloom copies its database into `backups` in your data folder
  (`hub-<old version>-to-<new version>-<time>.sqlite`) before it changes anything. It keeps the newest 3 copies, and any
  from the last 14 days (`FNLOOM_BACKUP_KEEP`, `FNLOOM_BACKUP_DAYS`; `FNLOOM_BACKUPS=false` turns it off). To go back,
  stop fnloom, install the version you had, and put the copy in place of `hub.sqlite`. These copies hold the database
  only; for everything (keys, files, systems), see [Backing up and restoring](#backing-up-and-restoring).
- An older version won't start on data a newer one has changed in a way it can't read: it says which version changed
  it, so you can start that one or put a backup back.
- Two copies of fnloom can share one data folder (as an update will, briefly, when the new version starts beside the old
  one): each scheduled job runs once between them, each run runs on one of them, and a window open on either sees
  everything. While they share it, `FNLOOM_PUBSUB_POLL` (250 ms) is how often each looks for what the other did; a copy
  alone on its folder writes and polls nothing extra. Set it to 0 only if you are sure one copy ever runs on the folder.
  Start a second copy next to a running one with `FNLOOM_HANDOVER=standby`; an older fnloom (0.8.2 or earlier) can't
  share a folder safely with a newer one any other way.
- Remove: `npm uninstall -g fnloom`, then delete the data folder (`~/.fnloom`, or `~/.harness` from before 0.8.0) if you don't want its data.
