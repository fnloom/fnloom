---
key: files-page
title: The Files page
description: What people see and do on the Files page and the Machines page's Files tab (browsing a machine's roots, viewing files, search, git changes and history, and comments), how a chat card opens a file there, and what of it a model can reach.
summary: "On the Files page people browse a machine's roots, view files, search, see git changes and history, and leave comments for the agent; a chat's file cards open files there."
question: What can people do on the Files page?
when: "When the person mentions the Files page, the Files tab or the Machines page, says they left a comment on a file, or asks where they can look through a machine's files themselves."
askedBy: system
lastModified: 2026-12-17
imports: ["fs/comments"]
tags: ["files"]
---
The **Files** page (in the app's main menu) is a read-only view of the roots of each connected machine (each fs
instance) the person may use, plus comments; with several machines a picker on top chooses one. The Machines page
shows the same as its **Files** tab, beside each machine's metrics. On it:

- a folder tree beside the open folder or file; quick open (Ctrl+P) finds a file by name;
- each file shown by its kind (code highlighted, pictures, pdfs, audio and video, tables for csv, a tree for json),
  with its source, its git state, its changes and its history;
- **Search** through the text of files under a folder;
- **Changes**: each root's git branch and changed files with their diffs; **History**: the commits that changed a file,
  a folder or the repository, and what each did;
- a zip download of a folder;
- **comments** on a file, on lines of it, on text selected in it, or on a marked area of a picture, with photos.

Everything is read live from that machine, as the signed-in person, under the same folder and sensitive-file rules as
the fs fns. People change files from the chat, not from the page.

In a chat, the card of a file fs/edit or fs/write changed, and of a file fs/read read, has **Open in files**: it opens
the Files page at that file on the machine the call ran on, with the changed lines (or the start of the window read)
marked. So when the person wants to look through a file you changed, point them there.

The page's own reads are for people: a model reads files with fs/read, finds them with fs/glob and fs/grep, and runs
git with fs/bash. What a model does reach is the comments people leave there, and it answers them:
[comments on files](context:fs/comments).
