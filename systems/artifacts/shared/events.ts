/**
 * The events the artifacts system tells the hub (`artifacts/<name>`): an artifact made, changed (at most once per
 * artifact per run every 30 seconds, so a run of many small edits is one event), reverted, deleted, found broken by its
 * check, exported, shared into or taken out of the shared library, and copied. Each is seen by whoever sees the
 * artifact (its person and admins; everyone for the shared library). The record events of both types are off: these
 * say what a change means.
 */
import { event, g } from '@fnloom/sdk';
import { ARTIFACT_KINDS, FORMATS } from './types.ts';

const ARTIFACT_TYPE = 'artifacts/Artifact';
const SHARED_TYPE = 'artifacts/SharedArtifact';

const ARTIFACT = g.field(g.text(), { docs: 'The artifact\'s record id (artifacts/read takes it).' });
const KIND = g.field(g.enum(ARTIFACT_KINDS), { docs: 'document, diagram, sheet, deck or page.' });
const TITLE = g.field(g.text(), { docs: 'Its title.' });
const VERSION = g.field(g.num({ min: 1, whole: true }), { docs: 'Its version after the change (artifacts/versions lists them).' });
const BY = g.field(g.text(), { docs: 'Who did it (an actor id).' });

export const ArtifactCreated = g.obj({
  artifact: ARTIFACT, kind: KIND, title: TITLE, version: VERSION,
  how: g.field(g.enum(['create', 'import', 'copy', 'template']), { docs: 'create: written in a chat; import: made from a file; copy: copied from another artifact; template: made from a template.' }),
  chat: g.field(g.optional(g.text()), { docs: 'The chat it was made in.' }),
  by: BY,
});

export const ArtifactChanged = g.obj({
  artifact: ARTIFACT, kind: KIND, title: TITLE, version: VERSION,
  op: g.field(g.text(), { docs: 'The fn that changed it (edit, rewrite, sheet_set, deck_insert_slide, page_edit, …); the first of the run\'s changes in the last 30 seconds.' }),
  by: BY,
});

export const ArtifactReverted = g.obj({
  artifact: ARTIFACT, kind: KIND, title: TITLE, version: VERSION,
  to: g.field(g.num({ min: 1, whole: true }), { docs: 'The version whose content it went back to.' }),
  by: BY,
});

export const ArtifactRemoved = g.obj({ artifact: ARTIFACT, kind: KIND, title: TITLE, by: BY });

export const ArtifactCheckFailed = g.obj({
  artifact: ARTIFACT, kind: KIND, title: TITLE,
  errors: g.field(g.num({ min: 1, whole: true }), { docs: 'How many errors its check found (a broken diagram, a bad formula, a slide that won\'t draw).' }),
  first: g.field(g.text(), { docs: 'The first error, cut to 200 characters.' }),
});

export const ArtifactExported = g.obj({
  artifact: ARTIFACT, kind: KIND, title: TITLE,
  format: g.field(g.enum(FORMATS), { docs: 'The file\'s format.' }),
  uri: g.field(g.text(), { docs: 'The file as a hub resource (hub://resources/…).' }),
  size: g.field(g.num({ min: 0, whole: true }), { docs: 'Its size in bytes.' }),
  by: BY,
});

export const ArtifactShared = g.obj({
  artifact: g.field(g.text(), { docs: 'The person\'s own artifact.' }),
  shared: g.field(g.text(), { docs: 'The copy in the shared library (artifacts/SharedArtifact).' }),
  kind: KIND, title: TITLE,
  again: g.field(g.bool(), { docs: 'True when it was shared before and the shared copy was brought up to date.' }),
  by: BY,
});

export const ArtifactUnshared = g.obj({
  artifact: g.field(g.text(), { docs: 'The person\'s own artifact it was shared from.' }),
  shared: g.field(g.text(), { docs: 'The copy taken out of the shared library.' }),
  kind: KIND, title: TITLE, by: BY,
});

export const ArtifactCopied = g.obj({
  artifact: g.field(g.text(), { docs: 'The new copy (the person\'s own).' }),
  from: g.field(g.text(), { docs: 'What it was copied from: one of theirs, or a copy in the shared library.' }),
  kind: KIND, title: TITLE, by: BY,
});

const own = { record: { type: ARTIFACT_TYPE, field: 'artifact' } } as const;
const ownSubject = { record: ARTIFACT_TYPE, field: 'artifact' } as const;

/** The artifacts system's events, by local name. */
export const artifactsEvents = {
  'artifact.created': event({
    group: 'artifacts',
    description: 'A new artifact (a document, diagram, sheet, deck or page) went into the person\'s library: made in a chat, imported from a file, or copied.',
    title: 'New {{kind}} "{{title}}"',
    payload: ArtifactCreated, subject: ownSubject, audience: own,
    search: { text: ['title'], embed: false },
    sample: { artifact: 'rec_1', kind: 'document', title: 'Launch plan', version: 1, how: 'create', chat: 'ses_1', by: 'act_1' },
    rate: { perMinute: 120 },
  }),
  'artifact.changed': event({
    group: 'artifacts',
    description: 'An artifact\'s content changed (an edit, a rewrite or any doc_, sheet_, deck_ or page_ change). Told at most once per artifact per run every 30 seconds, so a run that makes many small edits is one event; `version` is the version after the first of them. Not for a revert (artifact.reverted).',
    title: '{{kind}} "{{title}}" changed ({{op}})',
    payload: ArtifactChanged, subject: ownSubject, audience: own,
    sample: { artifact: 'rec_1', kind: 'sheet', title: 'Budget', version: 4, op: 'sheet_set', by: 'act_1' },
    rate: { perMinute: 300 },
  }),
  'artifact.reverted': event({
    group: 'artifacts',
    description: 'An artifact went back to an earlier version\'s content (artifacts/revert), saved as a new version.',
    title: '{{kind}} "{{title}}" went back to version {{to}}',
    payload: ArtifactReverted, subject: ownSubject, audience: own,
    sample: { artifact: 'rec_1', kind: 'document', title: 'Launch plan', version: 7, to: 3, by: 'act_1' },
    rate: { perMinute: 60 },
  }),
  'artifact.removed': event({
    group: 'artifacts',
    description: 'An artifact was deleted from the person\'s library (artifacts/remove). A copy shared before stays in the shared library.',
    title: '{{kind}} "{{title}}" deleted',
    payload: ArtifactRemoved, subject: ownSubject, audience: own,
    sample: { artifact: 'rec_1', kind: 'diagram', title: 'Order flow', by: 'act_1' },
    rate: { perMinute: 120 },
  }),
  'artifact.check_failed': event({
    group: 'artifacts',
    description: 'An artifact\'s check found errors: a change broke it (it had none before), or artifacts/check was asked and found some. Not told again for each change while it stays broken.',
    title: '{{kind}} "{{title}}" has {{errors}} errors: {{first}}',
    payload: ArtifactCheckFailed, subject: ownSubject, audience: own,
    untrusted: ['first'],
    sample: { artifact: 'rec_1', kind: 'diagram', title: 'Order flow', errors: 1, first: 'Line 3: expected an arrow (-->)' },
    rate: { perMinute: 120 },
  }),
  'artifact.exported': event({
    group: 'artifacts',
    description: 'An artifact was exported as a file (PDF, Word, Excel, PowerPoint, CSV, HTML, SVG, PNG, …) for the person to download. Not for pictures drawn for the model to look at (artifacts/render).',
    title: '"{{title}}" exported as {{format}}',
    payload: ArtifactExported, subject: ownSubject, audience: [own, { record: { type: SHARED_TYPE, field: 'artifact' } }],
    sample: { artifact: 'rec_1', kind: 'document', title: 'Launch plan', format: 'pdf', uri: 'hub://resources/private/act_1/artifacts/rec_1/launch-plan.pdf', size: 48_213, by: 'act_1' },
    rate: { perMinute: 120 },
  }),
  'artifact.shared': event({
    group: 'artifacts',
    description: 'A person put a copy of their artifact into the shared library, where everyone who uses artifacts sees it, or brought that copy up to date (`again`).',
    title: '"{{title}}" shared',
    payload: ArtifactShared, subject: { record: SHARED_TYPE, field: 'shared' }, audience: { record: { type: SHARED_TYPE, field: 'shared' } },
    search: { text: ['title'], embed: false },
    sample: { artifact: 'rec_1', shared: 'rec_2', kind: 'deck', title: 'Spring launch', again: false, by: 'act_1' },
    rate: { perMinute: 60 },
  }),
  'artifact.unshared': event({
    group: 'artifacts',
    description: 'A person took their copy of an artifact out of the shared library; their own artifact stays.',
    title: '"{{title}}" taken out of the shared library',
    payload: ArtifactUnshared, subject: { record: SHARED_TYPE, field: 'shared' }, audience: { record: { type: SHARED_TYPE, field: 'shared' } },
    sample: { artifact: 'rec_1', shared: 'rec_2', kind: 'deck', title: 'Spring launch', by: 'act_1' },
    rate: { perMinute: 60 },
  }),
  'artifact.copied': event({
    group: 'artifacts',
    description: 'A person copied an artifact (one of theirs, or one from the shared library) into a new one of their own. artifact.created fires for the copy too.',
    title: 'Copied "{{title}}"',
    payload: ArtifactCopied, subject: ownSubject, audience: own,
    sample: { artifact: 'rec_3', from: 'rec_2', kind: 'deck', title: 'Spring launch', by: 'act_1' },
    rate: { perMinute: 60 },
  }),
};
