/**
 * The Files page (`/s/fs/files`, also the Files tab of the Machines page): what its fns take and give, as zod schemas (the page parses every answer with
 * them) and as the fns themselves. Browsing, viewing and git are page-only reads (`visibility: 'user'`); comments are
 * kept in fs's own store, and the chat agent reads and answers them through `fs/comments`, `fs/comment`,
 * `fs/commented_files`, `fs/comment_reply` and `fs/comment_resolve`.
 *
 * Paths are a root's name and the path under it with `/` (`app/src/main.ts`; `app` for the root itself), the same way
 * fs's other fns take them. `''` is the machine itself: the list of its roots.
 */
import { fn, g, ginAs } from '@fnloom/sdk';
import { z } from 'zod';

/** The Files page's segment (`/s/fs/files`): the machines' files, where a chat card's "Open in files" goes. */
export const FILES_PAGE = 'files';

// ─── limits the server and the page share ────────────────────────────────────

/** Photos one comment can carry. */
export const PHOTOS_MAX = 8;
/** Largest photo (or marked-up picture) kept, in bytes once decoded: a phone shot shrunk to 2048 px fits well under. */
export const PHOTO_BYTES_MAX = 2_500_000;
/** The longest side a photo is shrunk to on the device before it is sent. */
export const PHOTO_SIDE_MAX = 2048;
/** Largest zip of a folder the page downloads, in bytes. */
export const ZIP_BYTES_MAX = 2_500_000;
/** Largest earlier version of a picture sent for before-and-after, in bytes. */
export const BLOB_BYTES_MAX = 2_500_000;
/** Text sent for a file at most, in characters; a longer file comes cut, with `truncated`. */
export const FILE_TEXT_MAX = 1_000_000;
/** Bytes of a binary file sent for its hex dump. */
export const HEX_BYTES = 16_384;
/** Strokes one markup can have, and numbers (x, y pairs) in one stroke. */
export const STROKES_MAX = 200;
export const STROKE_NUMBERS_MAX = 4_000;
/** Longest comment or reply, in characters. */
export const BODY_MAX = 20_000;

// ─── browsing ────────────────────────────────────────────────────────────────

/** How a file differs from git's last commit. */
export const GitMark = z.enum(['new', 'added', 'modified', 'deleted', 'renamed', 'conflict']);
export type GitMark = z.infer<typeof GitMark>;

/** One entry of a folder. */
export const FolderEntry = z.object({
  name: z.string(),
  /** The root's name and the path under it. */
  path: z.string(),
  /** Its `file://` uri, for the hub's downloads. */
  uri: z.string(),
  type: z.enum(['file', 'folder', 'link']),
  size: z.number().int().min(0),
  modifiedAt: z.number(),
  /** Open comments on it (on a folder: on anything under it). */
  comments: z.number().int().min(0),
  git: GitMark.optional(),
});
export type FolderEntry = z.infer<typeof FolderEntry>;

/** A folder as the page shows it: its entries, how many were left out, and its README. */
export const FolderView = z.object({
  path: z.string(),
  /** The root it is in; '' for the machine's own list of roots. */
  root: z.string(),
  entries: z.array(FolderEntry),
  /** Sensitive entries left out (gitignored, env files, keys, credentials). */
  hidden: z.number().int().min(0),
  truncated: z.boolean(),
  readme: z.object({ path: z.string(), text: z.string() }).optional(),
  /** Whether the folder is in a git repository. */
  repo: z.boolean(),
});
export type FolderView = z.infer<typeof FolderView>;

/** What a file is, which picks its viewer. */
export const FileKind = z.enum(['code', 'text', 'markdown', 'image', 'svg', 'audio', 'video', 'pdf', 'csv', 'json', 'html', 'binary']);
export type FileKind = z.infer<typeof FileKind>;

/** One file as the page opens it. */
export const FileView = z.object({
  path: z.string(),
  uri: z.string(),
  name: z.string(),
  kind: FileKind,
  mime: z.string(),
  /** The language its code is in (`typescript`), for highlighting. */
  language: z.string().optional(),
  size: z.number().int().min(0),
  modifiedAt: z.number(),
  /** Changes whenever the file does. */
  version: z.string(),
  /** Its text, for a kind that has text. */
  text: z.string().optional(),
  /** The text was cut at `FILE_TEXT_MAX`. */
  truncated: z.boolean(),
  /** The first bytes of a binary file, base64, for its hex dump. */
  head: z.string().optional(),
  git: GitMark.optional(),
  /** Whether the file is in a git repository (its History and Changes tabs). */
  repo: z.boolean(),
});
export type FileView = z.infer<typeof FileView>;

/** The files of a root (or every root), for quick open. */
export const PathList = z.object({ paths: z.array(z.string()), truncated: z.boolean() });
export type PathList = z.infer<typeof PathList>;

/** Lines that matched a search. */
export const SearchHits = z.object({
  matches: z.array(z.object({ path: z.string(), line: z.number().int().min(1), text: z.string() })),
  hidden: z.number().int().min(0),
  truncated: z.boolean(),
});
export type SearchHits = z.infer<typeof SearchHits>;

/** A folder zipped, base64. */
export const ZipFile = z.object({ name: z.string(), data: z.string(), size: z.number().int().min(0) });
export type ZipFile = z.infer<typeof ZipFile>;

/** Where a path as fs's other fns take it is on the page: its page path, and whether it is a file or a folder. */
export const FilePlace = z.object({ path: z.string(), type: z.enum(['file', 'folder']) });
export type FilePlace = z.infer<typeof FilePlace>;

/** The versions of some paths now (`null`: gone or hidden), for live reload. */
export const Versions = z.object({ versions: z.array(z.object({ path: z.string(), version: z.string().nullable() })) });
export type Versions = z.infer<typeof Versions>;

// ─── git ─────────────────────────────────────────────────────────────────────

/** A changed file in the work tree. */
export const GitChange = z.object({
  path: z.string(),
  state: GitMark,
  staged: z.boolean(),
  unstaged: z.boolean(),
  from: z.string().optional(),
  added: z.number().int().min(0).optional(),
  removed: z.number().int().min(0).optional(),
});
export type GitChange = z.infer<typeof GitChange>;

/** One root's repository now: its branch, how far it is from its upstream, and what changed. */
export const RepoStatus = z.object({
  root: z.string(),
  branch: z.string(),
  upstream: z.string().optional(),
  ahead: z.number().int().min(0),
  behind: z.number().int().min(0),
  head: z.string().optional(),
  changes: z.array(GitChange),
  /** Changed files left out because they are sensitive. */
  hidden: z.number().int().min(0),
});
export type RepoStatus = z.infer<typeof RepoStatus>;

export const GitStatusView = z.object({ repos: z.array(RepoStatus) });
export type GitStatusView = z.infer<typeof GitStatusView>;

/** A file's diff: the working tree against the last commit (untracked files against nothing), or what a commit did. */
export const FileDiff = z.object({ path: z.string(), diff: z.string(), binary: z.boolean(), truncated: z.boolean() });
export type FileDiff = z.infer<typeof FileDiff>;

/** Where a commit is: on a remote, only on this machine, on the upstream but not pulled, or unknown (no remotes). */
export const CommitState = z.enum(['pushed', 'local', 'incoming', 'unknown']);
export type CommitState = z.infer<typeof CommitState>;

export const CommitLine = z.object({
  hash: z.string(),
  short: z.string(),
  author: z.string(),
  time: z.number(),
  subject: z.string(),
  parents: z.array(z.string()),
  state: CommitState,
});
export type CommitLine = z.infer<typeof CommitLine>;

/** A page of a file's or folder's commits (`--follow` for a file), newest first. */
export const FileLog = z.object({ commits: z.array(CommitLine), more: z.boolean() });
export type FileLog = z.infer<typeof FileLog>;

/** A page of a repository's commits, and on the first page the upstream's commits not pulled yet. */
export const RepoHistory = z.object({
  commits: z.array(CommitLine),
  incoming: z.array(CommitLine),
  incomingTotal: z.number().int().min(0),
  /** How many commits are not pushed ("1000+" past the count's limit); first page only. */
  localTotal: z.string().optional(),
  more: z.boolean(),
  remotes: z.boolean(),
  upstream: z.string().optional(),
});
export type RepoHistory = z.infer<typeof RepoHistory>;

/** One commit and the files (in the root) it changed. */
export const CommitView = z.object({
  commit: CommitLine.extend({ email: z.string(), body: z.string() }),
  files: z.array(z.object({
    path: z.string(), state: GitMark, from: z.string().optional(),
    added: z.number().int().min(0).optional(), removed: z.number().int().min(0).optional(),
  })),
  hidden: z.number().int().min(0),
});
export type CommitView = z.infer<typeof CommitView>;

/** A file's bytes as of a commit, base64 (a picture's before). */
export const Blob = z.object({ mime: z.string(), data: z.string(), size: z.number().int().min(0) });
export type Blob = z.infer<typeof Blob>;

// ─── comments ────────────────────────────────────────────────────────────────

/** Who wrote a comment or a reply, and whether it was a person or the chat agent. */
export const Author = z.object({ id: z.string(), name: z.string() });
export const CommentFrom = z.enum(['person', 'agent']);
export const CommentStatus = z.enum(['open', 'resolved']);
export type CommentStatus = z.infer<typeof CommentStatus>;

/** The area of a picture a comment marks, in the picture's own pixels. */
export const Area = z.object({ x: z.number().min(0), y: z.number().min(0), w: z.number().min(0), h: z.number().min(0) });
export type Area = z.infer<typeof Area>;

/** Hand-drawn marks: each stroke a run of points [x0, y0, x1, y1, …] as fractions (0–1) of the picture's size. */
export const Strokes = z.array(z.array(z.number().min(0).max(1)).min(2).max(STROKE_NUMBERS_MAX)).max(STROKES_MAX);
export type Strokes = z.infer<typeof Strokes>;

export const Reply = z.object({ id: z.string(), author: Author, from: CommentFrom, body: z.string(), at: z.number() });
export type Reply = z.infer<typeof Reply>;

/** A photo kept with a comment (or the picture with its marks drawn on): its id, to fetch with `fs/comment_photo`. */
export const PhotoRef = z.object({ id: z.string(), mime: z.string(), size: z.number().int().min(0) });
export type PhotoRef = z.infer<typeof PhotoRef>;

/** A comment on a file, a range of its lines, text selected in it, or an area of a picture. */
export const Comment = z.object({
  id: z.string(),
  path: z.string(),
  /** 1-based first and last line; absent for a comment on the whole file. */
  line: z.number().int().min(1).optional(),
  endLine: z.number().int().min(1).optional(),
  /** The lines as they were when it was written, or the text that was selected. */
  quote: z.string().optional(),
  /** The quote is text that was selected, not whole lines. */
  selected: z.boolean().optional(),
  body: z.string(),
  author: Author,
  from: CommentFrom,
  status: CommentStatus,
  createdAt: z.number(),
  updatedAt: z.number().optional(),
  area: Area.optional(),
  strokes: Strokes.optional(),
  /** The picture with the marks drawn on. */
  markup: PhotoRef.optional(),
  photos: z.array(PhotoRef),
  /** The commit the file was at (short hash), when in git. */
  commit: z.string().optional(),
  replies: z.array(Reply),
});
export type Comment = z.infer<typeof Comment>;

export const CommentList = z.object({ comments: z.array(Comment), more: z.boolean() });
export type CommentList = z.infer<typeof CommentList>;

/** One comment with the file's lines it is on, read now (with a few lines around them). */
export const CommentWithLines = z.object({
  comment: Comment,
  lines: z.object({ start: z.number().int().min(1), text: z.string() }).optional(),
});
export type CommentWithLines = z.infer<typeof CommentWithLines>;

/** The files with comments or markup. */
export const CommentedFiles = z.object({
  files: z.array(z.object({
    path: z.string(),
    open: z.number().int().min(0),
    resolved: z.number().int().min(0),
    /** Comments with picture markup. */
    markup: z.number().int().min(0),
    photos: z.number().int().min(0),
    lastAt: z.number(),
  })),
});
export type CommentedFiles = z.infer<typeof CommentedFiles>;

export const PhotoAdded = z.object({ photo: PhotoRef, count: z.number().int().min(0) });
export const Deleted = z.object({ deleted: z.boolean() });

// ─── the fns ─────────────────────────────────────────────────────────────────

const PAGE_PATH = 'A root\'s name and the path under it with `/` (`app/src/main.ts`), or `\'\'` for the list of roots.';
const pagePath = () => g.field(g.text(), { docs: PAGE_PATH });
const COMMENT_PATH = 'A root\'s name and the path under it with `/` (`app/docs/plan.md`): a file, or a folder for everything under it.';
/** A page read: the page's own (people only, not the model), free, changing nothing. */
const page = () => ({ effects: { mode: 'read' as const, free: true }, tags: ['read'], visibility: 'user' as const, group: 'files' as const });

/**
 * The fns behind the Files tab, spread into fs's contract. The page reads with the hub's quiet read (`readFn`, on the
 * machine picked) and writes comments as the person's own runs (`host.runs`).
 */
export const FILES_PAGE_FNS = {
  files_folder: fn({
    ...page(),
    description: 'A folder for the Files tab: its entries with their size, change time, git state and open comments, and its README.',
    instructions: 'The Files tab\'s folder view; people see it, the model doesn\'t. Sensitive entries are left out and counted in `hidden`.',
    args: g.obj({ path: pagePath() }),
    returns: ginAs(FolderView),
    examples: [{ args: { path: 'app/src' } }, { args: { path: '' }, note: 'The machine\'s roots.' }],
  }),
  files_file: fn({
    ...page(),
    description: 'A file for the Files tab: what it is, its text (or the first bytes of a binary file) and its git state.',
    instructions: 'The Files tab\'s file view; people see it, the model doesn\'t (it reads files with fs/read). Sensitive files are refused.',
    args: g.obj({ path: pagePath() }),
    returns: ginAs(FileView),
    examples: [{ args: { path: 'app/README.md' } }],
  }),
  files_paths: fn({
    ...page(),
    description: 'Every file under a root (or every root), for quick open. Sensitive files are left out.',
    instructions: 'Quick open\'s list on the Files tab; people see it, the model doesn\'t (it finds files with fs/glob).',
    args: g.obj({ root: g.optional(g.text()) }),
    returns: ginAs(PathList),
    examples: [{ args: {} }, { args: { root: 'app' } }],
  }),
  files_search: fn({
    ...page(),
    description: 'Search the text of files under a folder: words or a regular expression, any case or exact, whole words, files named like `include`.',
    instructions: 'The Files tab\'s search; people see it, the model doesn\'t (it searches with fs/grep).',
    args: g.obj({
      query: g.text({ minLength: 1 }),
      path: g.field(g.optional(g.text()), { docs: PAGE_PATH }),
      regex: g.optional(g.bool()),
      caseSensitive: g.optional(g.bool()),
      word: g.optional(g.bool()),
      include: g.field(g.optional(g.text()), { docs: 'A glob of the files to look in (`*.ts`, `src/**`).' }),
      limit: g.optional(g.num({ min: 1, max: 1000, whole: true })),
    }),
    returns: ginAs(SearchHits),
    examples: [{ args: { query: 'TODO', path: 'app', include: '*.ts' } }, { args: { query: 'load(ed)?\\b', regex: true, caseSensitive: true } }],
  }),
  files_zip: fn({
    ...page(),
    description: 'A folder as a zip to download, sensitive files left out.',
    instructions: 'The Files tab\'s zip download; people see it, the model doesn\'t. A zip past the size limit is refused: download a smaller folder.',
    args: g.obj({ path: pagePath() }),
    returns: ginAs(ZipFile),
    examples: [{ args: { path: 'app/docs' } }],
  }),
  files_versions: fn({
    ...page(),
    description: 'The current versions of some files and folders, so the Files tab can reload what changed.',
    instructions: 'The Files tab asks it every few seconds to reload what changed on the machine; `null` is a path gone or hidden.',
    args: g.obj({ paths: g.list(g.text(), { maxLength: 50 }) }),
    returns: ginAs(Versions),
    examples: [{ args: { paths: ['app/src', 'app/src/main.ts'] } }],
  }),
  files_locate: fn({
    ...page(),
    description: 'Where a file or folder named the way fs\'s other fns name it (relative to the first root, starting with a root\'s name, or absolute inside a root) is on the Files page: its page path and whether it is a file or a folder.',
    instructions: 'The Files page asks it to open a file a chat card points at ("Open in files"); people see it, the model doesn\'t. A path outside the roots, missing or sensitive is refused, as fs/read refuses it.',
    args: g.obj({ path: g.field(g.text({ minLength: 1 }), { docs: 'A path as fs/read takes it: relative to the first root, starting with a root\'s name, or absolute inside a root.' }) }),
    returns: ginAs(FilePlace),
    examples: [{ args: { path: 'src/main.ts' }, note: 'Under the first root.' }, { args: { path: '/home/me/app/src/main.ts' }, note: 'Absolute, inside a root.' }],
  }),
  git_status: fn({
    ...page(),
    description: 'Each root\'s git repository now: branch, how far ahead or behind its upstream, and the changed files, untracked ones included.',
    instructions: 'The Files tab\'s Changes view; people see it, the model doesn\'t (it runs git with fs/bash).',
    args: g.obj({ root: g.optional(g.text()) }),
    returns: ginAs(GitStatusView),
    examples: [{ args: {} }],
  }),
  git_diff: fn({
    ...page(),
    description: 'A file\'s diff: the working tree against the last commit (an untracked file against nothing), or what one commit did to it.',
    instructions: 'The Files tab\'s diffs; `from` is the old path of a file a commit renamed.',
    args: g.obj({ path: pagePath(), rev: g.optional(g.text({ minLength: 4 })), from: g.optional(g.text()) }),
    returns: ginAs(FileDiff),
    examples: [{ args: { path: 'app/src/main.ts' } }, { args: { path: 'app/src/main.ts', rev: '3f2a9c1' }, note: 'What that commit changed.' }],
  }),
  git_log: fn({
    ...page(),
    description: 'A page of the commits that changed a file (following renames) or a folder, newest first.',
    instructions: 'The Files tab\'s History of a file or folder; `skip` and `limit` page through it.',
    args: g.obj({ path: pagePath(), skip: g.optional(g.num({ min: 0, whole: true })), limit: g.optional(g.num({ min: 1, max: 200, whole: true })) }),
    returns: ginAs(FileLog),
    examples: [{ args: { path: 'app/src/main.ts' } }, { args: { path: 'app/src', skip: 30, limit: 30 }, note: 'The next page.' }],
  }),
  git_history: fn({
    ...page(),
    description: 'A page of a root\'s repository history: each commit pushed or only here, and the upstream\'s commits not pulled yet.',
    instructions: 'The Files tab\'s repository History; the first page also lists the upstream\'s commits not pulled yet.',
    args: g.obj({ root: g.text({ minLength: 1 }), skip: g.optional(g.num({ min: 0, whole: true })), limit: g.optional(g.num({ min: 1, max: 200, whole: true })), query: g.optional(g.text()) }),
    returns: ginAs(RepoHistory),
    examples: [{ args: { root: 'app' } }, { args: { root: 'app', query: 'login' }, note: 'Commits whose message says login.' }],
  }),
  git_commit: fn({
    ...page(),
    description: 'One commit: who, when, its message, and the files in the root it changed.',
    instructions: 'The Files tab\'s view of one commit; sensitive files are left out and counted in `hidden`.',
    args: g.obj({ root: g.text({ minLength: 1 }), rev: g.text({ minLength: 4 }) }),
    returns: ginAs(CommitView),
    examples: [{ args: { root: 'app', rev: '3f2a9c1' } }],
  }),
  git_blob: fn({
    ...page(),
    description: 'A file\'s bytes as of a commit (a picture before it changed), base64.',
    instructions: 'The Files tab\'s before-and-after of a picture; larger files are refused.',
    args: g.obj({ path: pagePath(), rev: g.text({ minLength: 1 }) }),
    returns: ginAs(Blob),
    examples: [{ args: { path: 'app/logo.png', rev: 'HEAD' } }],
  }),

  comments: fn({
    group: 'files',
    description: 'The comments people left on files under the roots (on lines, selected text, or marked areas of pictures), with their replies, newest first.',
    instructions: 'People leave comments on files from the Files tab of the Machines page. Read the open ones before working on a file someone commented on; each gives the path, the lines or quote it is on, and the replies. Answer one with fs/comment_reply, and mark it done with fs/comment_resolve once what it asks is done. `since` gives only comments changed since a time.',
    args: g.obj({
      path: g.field(g.optional(g.text()), { docs: COMMENT_PATH }),
      status: g.optional(g.enum(['open', 'resolved', 'all'])),
      since: g.field(g.optional(g.timestamp()), { docs: 'Only comments written, answered or resolved since then.' }),
      limit: g.optional(g.num({ min: 1, max: 200, whole: true })),
    }),
    returns: ginAs(CommentList),
    effects: { mode: 'read', free: true },
    tags: ['read'],
    examples: [{ args: {}, note: 'The open comments.' }, { args: { path: 'app/docs/plan.md', status: 'all' } }],
    status: {
      active: { one: 'Reading comments…', many: 'Reading comments…' },
      retry: { one: 'Reading comments again…', many: 'Reading comments again…' },
      done: { one: 'Read comments', many: 'Read comments' },
      failed: { one: 'Reading comments failed', many: '{n} comment reads failed' },
    },
  }),
  comment: fn({
    group: 'files',
    description: 'One comment with its replies and the file\'s lines it is on as they are now, with a few lines around them.',
    instructions: 'Use it to see exactly what a comment is about before you answer or change the file. `uri` is the file\'s `file://` uri when you have it (it says which machine the comment is on).',
    args: g.obj({ id: g.text({ minLength: 1 }), uri: g.optional(g.text()) }),
    returns: ginAs(CommentWithLines),
    effects: { mode: 'read', free: true },
    tags: ['read'],
    examples: [{ args: { id: 'c_8f2k1' } }],
  }),
  commented_files: fn({
    group: 'files',
    description: 'The files people have comments or picture markup on, with how many are open and resolved.',
    instructions: 'Start here to see what people asked about: then read a file\'s comments with fs/comments and its `path`.',
    args: g.obj({ status: g.optional(g.enum(['open', 'resolved', 'all'])) }),
    returns: ginAs(CommentedFiles),
    effects: { mode: 'read', free: true },
    tags: ['read'],
    examples: [{ args: {} }, { args: { status: 'all' }, note: 'Resolved ones too.' }],
  }),
  comment_add: fn({
    group: 'files',
    description: 'Leave a comment on a file, on lines of it, on text selected in it, or on an area of a picture.',
    instructions: 'People write comments from the Files tab; the model answers them with fs/comment_reply instead.',
    args: g.obj({
      path: g.text({ minLength: 1 }),
      line: g.optional(g.num({ min: 1, whole: true })),
      endLine: g.optional(g.num({ min: 1, whole: true })),
      quote: g.optional(g.text()),
      selected: g.optional(g.bool()),
      body: g.text({ minLength: 1, maxLength: BODY_MAX }),
      area: g.optional(ginAs(Area)),
      strokes: g.optional(ginAs(Strokes)),
      markup: g.field(g.optional(g.text()), { docs: 'The picture with the marks drawn on, a PNG or JPEG as base64.' }),
    }),
    returns: ginAs(Comment),
    effects: { mode: 'write', free: true },
    visibility: 'user',
    examples: [{ args: { path: 'app/src/main.ts', line: 12, endLine: 14, body: 'Rename this, it reads like a getter.' } }],
  }),
  comment_photo_add: fn({
    group: 'files',
    description: `Add a photo to a comment (at most ${PHOTOS_MAX}), shrunk on the device to ${PHOTO_SIDE_MAX} px.`,
    instructions: 'The Files tab sends each photo of a comment on its own, after the comment.',
    args: g.obj({ id: g.text({ minLength: 1 }), mime: g.enum(['image/jpeg', 'image/png', 'image/webp']), data: g.field(g.text({ minLength: 1 }), { docs: 'The photo, base64.' }) }),
    returns: ginAs(PhotoAdded),
    effects: { mode: 'write', free: true },
    visibility: 'user',
    examples: [{ args: { id: 'c_8f2k1', mime: 'image/jpeg', data: '/9j/4AAQSkZJRg==' } }],
  }),
  comment_photo: fn({
    ...page(),
    description: 'A comment\'s photo (or its marked-up picture), base64.',
    instructions: 'The Files tab shows a comment\'s photos with it.',
    args: g.obj({ photo: g.text({ minLength: 1 }) }),
    returns: ginAs(Blob),
    examples: [{ args: { photo: 'p_2kq91' } }],
  }),
  comment_reply: fn({
    group: 'files',
    description: 'Reply to a comment on a file.',
    instructions: 'Say what you did about it, or ask what you need to know. Mark it done with fs/comment_resolve when it is.',
    args: g.obj({ id: g.text({ minLength: 1 }), body: g.text({ minLength: 1, maxLength: BODY_MAX }) }),
    returns: ginAs(Comment),
    effects: { mode: 'write', free: true },
    examples: [{ args: { id: 'c_8f2k1', body: 'Renamed it to loadSettings in src/main.ts.' } }],
  }),
  comment_resolve: fn({
    group: 'files',
    description: 'Mark a comment resolved (done), or open it again.',
    instructions: 'Resolve a comment once what it asks is done; say what you did first with fs/comment_reply.',
    args: g.obj({ id: g.text({ minLength: 1 }), resolved: g.optional(g.bool()) }),
    returns: ginAs(Comment),
    effects: { mode: 'write', free: true },
    examples: [{ args: { id: 'c_8f2k1' } }, { args: { id: 'c_8f2k1', resolved: false }, note: 'Open it again.' }],
  }),
  comment_delete: fn({
    group: 'files',
    description: 'Delete a comment you wrote, with its replies and photos.',
    instructions: 'Only the comment\'s author or an admin can delete it; others resolve it.',
    args: g.obj({ id: g.text({ minLength: 1 }) }),
    returns: ginAs(Deleted),
    effects: { mode: 'delete', free: true },
    visibility: 'user',
    examples: [{ args: { id: 'c_8f2k1' } }],
  }),
};
