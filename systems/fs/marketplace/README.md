# Files

Files and a shell on a computer, over the folders an admin picks. The chat can read, search and edit files there,
run commands, and look at git history. Run one on each machine you want to reach.

## What you can ask

- "Find where the retry limit is set in the projects folder and raise it to 5."
- "What changed in this repository since Monday?"
- "Run the tests in the api folder and tell me what failed."
- "Zip the reports folder and send it to me."

## Folders as context

On the Context page's Sources tab, **Add source › Folders on a machine** keeps folders of this computer as context in
a group: choose the machine (one fs instance), then one or more folders under its roots with the folder picker. The
file rules decide what comes in: the types of file, the largest size, and patterns and folders to leave out (it starts
leaving out `node_modules`, logs and lock files; hidden files and folders such as `.git` stay out unless you ask). fs
never hands over what its sensitivity rules cover (env files, keys, credentials, gitignored files), whatever the rules
say. It syncs by hand, every so often, or live: fs watches the folders and the hub syncs soon after files change,
reading only the files whose size or time changed. A person can only choose machines and folders they may use.

## What it needs

- A computer of yours for it to run on, connected to the hub (`fnloom system run fs --hub <hub URL>` on a hub that
  runs on a server).
- The folders it may use, chosen on its config page, each readable or writable.

## Events

What a hook can react to (Admin › Events turns each on or off):

- A git commit a command made, and comments on files in the Files tab (added, replied to, resolved, deleted).
- Off until an admin turns them on, since agents touch many files: each file written or deleted by the chat, each
  command finishing, and files changed outside the hub (an editor, a sync, a build), gathered every few seconds into
  one event per folder.
- For admins: the systems this computer hosts (installed, failing to install, changing state, crashing), fs
  restarting, and a machine metric crossing a threshold set in the config (`metrics.thresholds`: low disk space, high
  memory, a hot GPU), told once each way.

## Limits

- Its file fns never reach outside the chosen folders. A shell command that reaches outside them asks first, and with
  the shell turned off commands are refused. The sensitive files an admin lists ask before they are touched.
- Shell commands and deleting files are marked as deletes, so your policies decide when they ask; commands stop after
  a time limit.
