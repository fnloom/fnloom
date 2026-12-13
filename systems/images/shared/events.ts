/**
 * The events the images system tells the hub (`images/<name>`): a picture made (generated, edited, varied, cut out,
 * transformed, kept or copied), a new version of one, one brought back to an older version, deleted, shared into or
 * taken out of the shared library, a paid picture call waiting for the person to agree to its cost, and a picture call
 * that failed. Each image event is seen by whoever sees the image (its person and admins; everyone for the shared
 * library); the spend and failure ones by whoever sees the run. The record events of both types are off: these say what
 * a change means.
 */
import { event, g } from '@fnloom/sdk';
import { ORIGINS, STEP_KINDS } from './types.ts';

const IMAGE_TYPE = 'images/Image';
const SHARED_TYPE = 'images/SharedImage';

const IMAGE = g.field(g.text(), { docs: 'The image\'s record id (images/read takes it).' });
const TITLE = g.field(g.text(), { docs: 'Its title.' });
const HOW = g.field(g.enum(STEP_KINDS), { docs: 'What made this version: generate, edit, variation, background (cut out), transform, mark, flatten, import (kept), copy, revert, …' });
const BY = g.field(g.text(), { docs: 'Who did it (an actor id).' });

export const ImageCreated = g.obj({
  image: IMAGE, title: TITLE, how: HOW,
  origin: g.field(g.enum(ORIGINS), { docs: 'generated, edited, imported or uploaded.' }),
  model: g.field(g.optional(g.text()), { docs: 'The image model that made it, when one did.' }),
  cost: g.field(g.optional(g.num({ min: 0 })), { docs: 'What making it cost, in US dollars, when a model did.' }),
  width: g.field(g.num({ min: 1, whole: true }), { docs: 'Its width in pixels.' }),
  height: g.field(g.num({ min: 1, whole: true }), { docs: 'Its height in pixels.' }),
  uri: g.field(g.text(), { docs: 'The picture as a hub resource (hub://resources/images/…).' }),
  by: BY,
});

export const ImageChanged = g.obj({
  image: IMAGE, title: TITLE, how: HOW,
  version: g.field(g.num({ min: 1, whole: true }), { docs: 'The new version (images/versions lists them).' }),
  model: g.field(g.optional(g.text()), { docs: 'The image model that made it, when one did.' }),
  cost: g.field(g.optional(g.num({ min: 0 })), { docs: 'What it cost, in US dollars, when a model made it.' }),
  uri: g.field(g.text(), { docs: 'The new version\'s picture.' }),
  by: BY,
});

export const ImageReverted = g.obj({
  image: IMAGE, title: TITLE,
  version: g.field(g.num({ min: 1, whole: true }), { docs: 'The new version.' }),
  to: g.field(g.num({ min: 1, whole: true }), { docs: 'The version whose picture it went back to.' }),
  by: BY,
});

export const ImageRemoved = g.obj({ image: IMAGE, title: TITLE, by: BY });

export const ImageShared = g.obj({
  image: g.field(g.text(), { docs: 'The person\'s own image.' }),
  shared: g.field(g.text(), { docs: 'The copy in the shared library (images/SharedImage).' }),
  title: TITLE,
  again: g.field(g.bool(), { docs: 'True when it was shared before and the shared copy was brought up to date.' }),
  by: BY,
});

export const ImageUnshared = g.obj({
  image: g.field(g.text(), { docs: 'The person\'s own image it was shared from.' }),
  shared: g.field(g.text(), { docs: 'The copy taken out of the shared library.' }),
  title: TITLE, by: BY,
});

export const SpendAsked = g.obj({
  run: g.field(g.text(), { docs: 'The run that asked.' }),
  proposed: g.field(g.text(), { docs: 'The proposed run the person agrees to (or declines) on its card; it makes the pictures once agreed.' }),
  what: g.field(g.text(), { docs: 'What it would make, in words ("Make a picture").' }),
  model: g.field(g.text(), { docs: 'The image model it would use.' }),
  estimate: g.field(g.num({ min: 0 }), { docs: 'Its estimated cost, in US dollars.' }),
  limit: g.field(g.num({ min: 0 }), { docs: 'The cost over which the admin asked to be asked first (`askOver`).' }),
});

export const GenerationFailed = g.obj({
  run: g.field(g.text(), { docs: 'The run whose picture call failed.' }),
  how: g.field(g.enum(['generate', 'edit', 'variations', 'remove_background']), { docs: 'Which fn called the model.' }),
  error: g.field(g.text(), { docs: 'What went wrong (no image model, a refusal, a quota), cut to 500 characters.' }),
  noModel: g.field(g.bool(), { docs: 'True when no image model was there to call (an admin adds one).' }),
});

const own = { record: { type: IMAGE_TYPE, field: 'image' } } as const;
const ownSubject = { record: IMAGE_TYPE, field: 'image' } as const;
const shared = { record: { type: SHARED_TYPE, field: 'shared' } } as const;

/** The images system's events, by local name. */
export const imagesEvents = {
  'image.created': event({
    group: 'images',
    description: 'A new picture went into the person\'s images library: generated, an edit or variation kept as a new image, a cut-out, a picture kept from a chat or file (save), or a copy. One event per picture (a call making three makes three).',
    title: 'New picture "{{title}}" ({{how}})',
    payload: ImageCreated, subject: ownSubject, audience: own,
    search: { text: ['title'], embed: false },
    sample: { image: 'rec_1', title: 'A lighthouse at dusk', how: 'generate', origin: 'generated', model: 'gpt-image-1', cost: 0.04, width: 1024, height: 1024, uri: 'hub://resources/images/f1/v1.png', by: 'act_1' },
    rate: { perMinute: 120 },
  }),
  'image.changed': event({
    group: 'images',
    description: 'A picture got a new version: an edit, a cut-out, a transform (crop, resize, rotate), marks drawn on it or drawn in. Not for a revert (image.reverted).',
    title: 'Picture "{{title}}" changed ({{how}}, version {{version}})',
    payload: ImageChanged, subject: ownSubject, audience: own,
    sample: { image: 'rec_1', title: 'A lighthouse at dusk', how: 'edit', version: 2, model: 'gpt-image-1', cost: 0.05, uri: 'hub://resources/images/f1/v2.png', by: 'act_1' },
    rate: { perMinute: 120 },
  }),
  'image.reverted': event({
    group: 'images',
    description: 'A picture went back to an older version\'s picture (images/revert), saved as a new version.',
    title: 'Picture "{{title}}" went back to version {{to}}',
    payload: ImageReverted, subject: ownSubject, audience: own,
    sample: { image: 'rec_1', title: 'A lighthouse at dusk', version: 4, to: 1, by: 'act_1' },
    rate: { perMinute: 60 },
  }),
  'image.removed': event({
    group: 'images',
    description: 'A picture was deleted from the person\'s library (images/remove). A copy shared before stays in the shared library.',
    title: 'Picture "{{title}}" deleted',
    payload: ImageRemoved, subject: ownSubject, audience: own,
    sample: { image: 'rec_1', title: 'A lighthouse at dusk', by: 'act_1' },
    rate: { perMinute: 120 },
  }),
  'image.shared': event({
    group: 'images',
    description: 'A person put a copy of their picture into the shared library, where everyone who uses images sees it, or brought that copy up to date (`again`).',
    title: 'Picture "{{title}}" shared',
    payload: ImageShared, subject: { record: SHARED_TYPE, field: 'shared' }, audience: shared,
    search: { text: ['title'], embed: false },
    sample: { image: 'rec_1', shared: 'rec_2', title: 'A lighthouse at dusk', again: false, by: 'act_1' },
    rate: { perMinute: 60 },
  }),
  'image.unshared': event({
    group: 'images',
    description: 'A person took their picture out of the shared library; their own image stays.',
    title: 'Picture "{{title}}" taken out of the shared library',
    payload: ImageUnshared, subject: { record: SHARED_TYPE, field: 'shared' }, audience: shared,
    sample: { image: 'rec_1', shared: 'rec_2', title: 'A lighthouse at dusk', by: 'act_1' },
    rate: { perMinute: 60 },
  }),
  'spend.asked': event({
    group: 'images',
    description: 'A picture call estimated over the admin\'s limit (`askOver`) did not spend: it asked the person to agree to its cost on a card. The pictures are made once they agree.',
    title: '{{what}} waits for agreement: about ${{estimate}}',
    payload: SpendAsked, subject: { kind: 'run', field: 'run' }, audience: { run: 'run' },
    sample: { run: 'run_1', proposed: 'run_2', what: 'Make 4 pictures', model: 'gpt-image-1', estimate: 0.68, limit: 0.25 },
    rate: { perMinute: 60 },
  }),
  'generation.failed': event({
    group: 'images',
    description: 'A picture call to an image model failed: no image model is set up, or the model refused or failed (a safety refusal, a quota, a timeout). Not for a call waiting on the person\'s agreement.',
    title: 'Picture call ({{how}}) failed: {{error}}',
    payload: GenerationFailed, subject: { kind: 'run', field: 'run' }, audience: { run: 'run' },
    untrusted: ['error'],
    sample: { run: 'run_1', how: 'generate', error: 'The image model refused the prompt.', noModel: false },
    rate: { perMinute: 120 },
  }),
};
