/**
 * The images system's contract (`shared/`). An image is a picture a model and a
 * person make and change together, kept as one record of the person's (`images/Image`) whose versions are its history:
 * each version points at its picture, a hub resource under `images/<folder>/`. A person may share a copy into the shared
 * library (`images/SharedImage`).
 *
 * - **Model fns** (through the hub, the `image` role): generate, edit (a painted area becomes a real mask; every model
 *   also gets a marked copy and the numbered notes), variations, remove_background (an edit with a transparent
 *   background). Each estimates its cost first and asks the person when it is over the admin's `askOver`.
 * - **Local fns** (sharp, free and instant): transform (crop, resize, rotate, flip, convert, compress), mark (marks the
 *   model draws to show the person something, saved as a layer), flatten (marks drawn into the picture), save (any hub
 *   resource into the library).
 * - **The library**: read, list, search (words and meaning, and pictures by meaning through the hub's image space),
 *   versions, revert, remove, copy, share, unshare. Upscaling waits for aeye's operation (decision `cutout-upscale`).
 * - **The client**: a card under every write, the Images page (`/s/images/library`), and image actions every picture in
 *   the app offers (Edit…, Variations, Remove background, Save to my images, Open in Images).
 */
import { type Infer, action, agents, context, fn, g, hub, imageAction, linear, system, type } from '@fnloom/sdk';
import {
  AsNewArg, Before, ExpectArg, How, IdArg, ImageShape, ImageView, LayerShape, LibraryArg, MARKUP_DOCS, MarkupInput, MaskUse, ModelArg, Origin, PictureArg, QualityArg,
  SharedBefore, SharedShape, ShapeShape, StepKind, Waiting,
} from './types.ts';
import { imagesEvents } from './events.ts';

export * from './types.ts';
export * from './embeds.ts';

/** The Images page's segment (`/s/images/library`, one image at `/s/images/library/<id>`). */
export const LIBRARY_PAGE = 'library';

/** The cost over which a model-spending fn asks the person first, when the admin set none. */
export const DEFAULT_ASK_OVER = 0.25;
/** The size a picture is made at when the call names none (decision `defaults`). */
export const DEFAULT_SIZE = '1024x1024';
/** The pixel sizes an aspect stands for. */
export const ASPECT_SIZES = { square: '1024x1024', portrait: '1024x1536', landscape: '1536x1024', wide: '1792x1024' } as const;

/** A person's image, as the hub keeps it. */
export const Image = type({
  description: 'A picture a person keeps in their images library, made or changed in chats or saved there: its title, about line, tags, the current picture (a hub resource) and what made this version (the step, its prompt, the model and its cost), the image it came from, and markup layers saved on it. Its versions are its history.',
  shape: ImageShape,
  display: { label: 'Image', plural: 'Images', icon: 'image', color: '#db2777', title: 'title', subtitle: 'origin' },
  // each image is its owner's; the hub searches the title, about line and prompts, by words and by meaning
  // the image.* events say what a change means, so no record events
  records: { shape: 'table', owner: 'person', search: { text: ['title', 'about', 'prompt'], embed: true }, events: false },
});

/** A copy of an image a person shared with everyone: the shared library. */
export const SharedImage = type({
  description: 'A copy of an image a person shared into the shared library, which everyone who uses images sees: the image as it was when shared (or shared again), who shared it and which of their images it came from.',
  shape: SharedShape,
  display: { label: 'Shared image', plural: 'Shared images', icon: 'users', color: '#0ea5e9', title: 'title', subtitle: 'origin' },
  records: { shape: 'table', owner: 'shared', search: { text: ['title', 'about', 'prompt'], embed: true }, events: false },
});

/** Words for a phase, the same for one run and for a group. */
const phases = (active: string, done: string, failed: string, many: string) => ({
  active: { one: active, many: `${many}…` },
  retry: { one: active, many: `${many} again…` },
  done: { one: done, many },
  failed: { one: failed, many: `${many} failed` },
});

const WRITE = { mode: 'write' as const, writes: ['images/Image' as const], reads: ['images/Image' as const, 'images/SharedImage' as const], keeps: ['resources' as const] };
/** The deps every write that keeps a picture calls: the hub keeps each picture as a resource. */
const KEEP = { importResource: hub.fns.resource_import };
const READ = { mode: 'read' as const, free: true, reads: ['images/Image' as const, 'images/SharedImage' as const] };

/** What a model-spending fn says about its cost, the same for each. */
const SPEND_WORDS = 'It costs a model call (roughly $0.01 to $0.25 a picture by model, size and quality; high quality and large sizes cost most). When the estimate is over the limit the admin set, the result says it waits for the person to agree to the cost (`waiting`): tell them what it will cost and end your turn; once they agree it runs and its card shows the picture.';

/** A list of images made, as generate and variations return it. */
const Made = g.obj({
  images: g.list(ImageView),
  model: g.optional(g.text()),
  cost: g.num({ min: 0 }),
  waiting: g.optional(Waiting),
  note: g.optional(g.text()),
});
/** An image changed by a model, as edit and remove_background return it. */
const Changed = g.obj({
  image: g.optional(ImageView),
  others: g.list(ImageView),
  /** The picture before the change, for a before and after. */
  before: g.optional(g.obj({ uri: g.text(), version: g.num({ min: 1, whole: true }) })),
  model: g.optional(g.text()),
  cost: g.num({ min: 0 }),
  how: g.optional(How),
  waiting: g.optional(Waiting),
  note: g.optional(g.text()),
});
/** An image changed without a model. */
const Kept = g.obj({
  image: ImageView,
  before: g.optional(g.obj({ uri: g.text(), version: g.num({ min: 1, whole: true }) })),
  note: g.optional(g.text()),
});

/** One op of a transform. */
const OpShape = g.obj({
  op: g.field(g.enum(['crop', 'resize', 'rotate', 'flip', 'convert', 'compress']), { docs: 'crop, resize, rotate, flip, convert or compress.' }),
  box: g.field(g.optional(g.tuple([g.num({ min: 0 }), g.num({ min: 0 }), g.num({ min: 0 }), g.num({ min: 0 })])), { docs: 'crop: [left, top, right, bottom], as fractions of the picture (0 to 1) unless `unit` is pixels.' }),
  unit: g.field(g.optional(g.enum(['fraction', 'pixels'])), { docs: 'crop: what the box is in (default fraction).' }),
  width: g.field(g.optional(g.num({ min: 1, max: 12000, whole: true })), { docs: 'resize: the width in pixels (the height follows unless given).' }),
  height: g.field(g.optional(g.num({ min: 1, max: 12000, whole: true })), { docs: 'resize: the height in pixels.' }),
  fit: g.field(g.optional(g.enum(['inside', 'cover', 'fill'])), { docs: 'resize with both sides: inside (default: keep its shape within the size), cover (fill the size, trimming the edges) or fill (stretch).' }),
  degrees: g.field(g.optional(g.num({ min: -360, max: 360 })), { docs: 'rotate: degrees clockwise (90, 180, 270; others leave see-through corners).' }),
  direction: g.field(g.optional(g.enum(['horizontal', 'vertical'])), { docs: 'flip: horizontal (mirror left to right) or vertical (upside down).' }),
  format: g.field(g.optional(g.enum(['png', 'jpeg', 'webp'])), { docs: 'convert: the new format (jpeg has no see-through parts).' }),
  quality: g.field(g.optional(g.num({ min: 1, max: 100, whole: true })), { docs: 'compress (or convert to jpeg or webp): 1 to 100, lower is smaller (default 80).' }),
});

/** The image models a person may use, each priced for one picture (the `models` fn's and the config page's `price_models`). */
export const ModelPrices = g.obj({ items: g.list(g.obj({ id: g.text(), name: g.text(), provider: g.optional(g.text()), cost: g.optional(g.num({ min: 0 })), mask: g.optional(MaskUse), role: g.bool(), problem: g.optional(g.text()) })) });
export type ModelPricesValue = Infer<typeof ModelPrices>;

/** The images system's contract. */
export const images = system('images', {
  description: 'Pictures the person keeps in their images library: made from words, edited (with marks that say where), varied, cut out from their background, cropped, resized and converted, marked up and shared, with every version kept.',
  about: [
    'Images: pictures you make and change with the person and keep in their images library, every version kept.',
    'images/generate makes pictures from words; images/edit changes one (marks the person drew say where and how; a painted area limits the change); images/variations makes new takes on one; images/remove_background cuts out the subject. These call an image model and cost money.',
    'images/transform crops, resizes, rotates, flips, converts and compresses for free; images/mark draws marks on a picture to show the person something; images/save keeps any picture (an attached one) in the library.',
    'Reach for it when the person wants a picture made or changed, or wants to keep one. To look at a picture use hub/resource_send (or hub/image_read when you can\'t see pictures). Load the context item images/guide before the first one.',
  ].join(' '),
  groups: [
    { name: 'images', title: 'Images', description: 'Make, edit, vary, cut out, transform, mark up, find, keep and share the person\'s pictures.' },
  ],
  // images are hub records; pictures are kept and read as hub resources; versions come from the hub; models through the hub
  grants: {
    // and it tells the hub what happens to pictures (events)
    hub: ['ai', 'data', 'fns', 'resources', 'approvals', 'events'],
    models: { roles: ['image'] },
    calls: [hub.fns.record_versions.name, hub.fns.resource_import.name, hub.fns.resource_send.name, hub.fns.search_resources.name],
  },
  contributes: [
    imageAction({ name: 'edit', label: 'Edit…', icon: 'edit', description: 'Mark up the picture and say what to change; an image model changes it.' }),
    imageAction({ name: 'variations', label: 'Variations', icon: 'copy', description: 'Three new takes on the picture.' }),
    imageAction({ name: 'remove_background', label: 'Remove background', icon: 'scissors', description: 'Keep the subject on a see-through background.' }),
    imageAction({ name: 'save', label: 'Save to my images', icon: 'image', description: 'Keep the picture in your images library.' }),
    imageAction({ name: 'open', label: 'Open in Images', icon: 'external', description: 'Open the picture on the Images page.' }),
  ],
  // its config page (client/ImagesConfig.vue): when to ask before spending, with the image models priced beside it
  configComponent: { component: 'ImagesConfig', mode: 'replace', actions: ['price_models'] },
  pages: [
    { segment: LIBRARY_PAGE, title: 'Images', description: 'Your pictures and the shared library: find them by words or by what they show, open one to see its history, mark it up and edit it.', icon: 'image', nav: 'main', component: 'LibraryPage' },
  ],
})
  .with({ types: { Image, SharedImage }, events: imagesEvents })
  .with({
    config: g.obj({
      askOver: g.field(g.optional(g.num({ min: 0, max: 1000 })), { docs: 'Ask the person before a picture call whose estimated cost is over this many dollars (default 0.25); 0 asks before every picture call, whatever it costs.' }),
    }),
    // the config page's check (`configComponent.actions`): sent by an admin, before the system has a config
    actions: {
      price_models: action({
        description: 'The image models the hub offers, each priced for one medium square picture, so the config page shows what a picture costs beside the limit. No model is called.',
        input: g.obj({}),
        returns: ModelPrices,
      }),
    },
  })
  .with({
    fns: {
      generate: fn({
        group: 'images',
        deps: KEEP,
        description: 'Make new pictures from a description with an image model, kept in the person\'s images library. Returns each new image (id, its picture\'s hub resource uri and size), the model and the cost.',
        instructions: [
          'Use it when the person wants a new picture (a drawing, photo, illustration, icon, poster art). To change a picture that exists use images/edit; for new takes on one, images/variations.',
          '`prompt` describes the whole picture: subject, setting, style, colors, light, mood and any words to show in it (quoted exactly). `aspect` (square, portrait, landscape, wide) or `size` ("1024x1536") sets the shape (default square 1024). `count` makes up to 4 at once. `background: transparent` gives a see-through background (for logos and stickers). `references` are pictures to copy a subject or style from (image ids or hub resource uris).',
          SPEND_WORDS,
          'The person sees the pictures in a card under the call; look at one yourself with hub/resource_send and its uri only when you need to check it.',
        ].join(' '),
        args: g.obj({
          prompt: g.field(g.text({ minLength: 1, maxLength: 8000 }), { docs: 'What the picture shows, in detail.' }),
          aspect: g.field(g.optional(g.enum(['square', 'portrait', 'landscape', 'wide'])), { docs: 'square (default), portrait, landscape or wide.' }),
          size: g.field(g.optional(g.text({ pattern: '^\\d{2,5}x\\d{2,5}$' })), { docs: 'An exact size in pixels ("1024x1536"), instead of aspect.' }),
          count: g.field(g.optional(g.num({ min: 1, max: 4, whole: true })), { docs: 'How many pictures (default 1).' }),
          quality: QualityArg,
          background: g.field(g.optional(g.enum(['opaque', 'transparent'])), { docs: 'transparent for a see-through background (default opaque).' }),
          references: g.field(g.optional(g.list(g.text({ minLength: 1 }), { maxLength: 8 })), { docs: 'Pictures to copy a subject or style from: image ids or hub resource uris.' }),
          model: ModelArg,
          title: g.field(g.optional(g.text({ minLength: 1, maxLength: 200 })), { docs: 'Its title in the library (made from the prompt when left out).' }),
          tags: g.field(g.optional(g.list(g.text({ minLength: 1, maxLength: 40 }))), { docs: 'Short lowercase labels.' }),
        }),
        returns: Made,
        undo: Before,
        progress: linear,
        roles: ['image'],
        examples: [
          { args: { prompt: 'A lighthouse on a rocky point at night, its beam sweeping over a calm sea, stars overhead, painted in soft watercolor.', aspect: 'portrait' } },
          { args: { prompt: 'A flat round badge with a smiling sun, two colors (orange and navy), no text.', background: 'transparent', count: 2 }, note: 'Two takes on a logo with a see-through background.' },
        ],
        status: phases('Making a picture…', 'Made {output.images.length} picture(s)', 'Making a picture failed', 'Making pictures'),
        effects: WRITE,
        // a picture made or marked for the person: its card is never folded into a group or the Dense line
        ungrouped: true,
        tags: ['images', 'write'],
      }),
      edit: fn({
        group: 'images',
        deps: KEEP,
        description: 'Change a picture with an image model, as a new version of the same image (or a new image with asNew). Marks the person drew say where and how: a painted area limits the change (as a real mask where the model takes one), and every model also gets a copy of the picture with the marks drawn and numbered, and their notes. Returns the new version, the picture before it, the model, the cost and `how` the marks were sent.',
        instructions: [
          'Use it when the person wants something in a picture changed, added, removed or restyled ("make the walls green", "add a hat", "make it look like a pencil drawing"). `image` is an image id or any hub resource uri (an attached picture). Pictures not yet in the library are kept there with the change.',
          '`prompt` says what to change, plainly; say what must stay the same too. `markup`: when the person marked the picture (a <markup> block under an attached picture gives its uri; a saved layer has a name), pass it so the change goes where they marked; you may also pass marks of your own. `references`: more pictures to combine or copy from. `keep`: high keeps the rest of the picture closest (default), low allows bigger changes. `asNew` keeps the original as it was.',
          '`how` in the result says how the marks reached the model: real (a mask: the change stays inside the painted area), described or dropped (only the marked copy and notes: the change may spill outside the marks; models that take a real mask keep to it best). Tell the person if it spilled.',
          SPEND_WORDS,
        ].join(' '),
        args: g.obj({
          image: PictureArg,
          prompt: g.field(g.text({ minLength: 1, maxLength: 8000 }), { docs: 'What to change, and what to keep.' }),
          markup: g.field(g.optional(MarkupInput), { docs: MARKUP_DOCS }),
          references: g.field(g.optional(g.list(g.text({ minLength: 1 }), { maxLength: 8 })), { docs: 'More pictures to combine or copy from: image ids or hub resource uris.' }),
          keep: g.field(g.optional(g.enum(['low', 'high'])), { docs: 'How closely to keep the rest of the picture: high (default) or low.' }),
          count: g.field(g.optional(g.num({ min: 1, max: 4, whole: true })), { docs: 'How many takes (default 1); the first becomes the new version, the others new images.' }),
          quality: QualityArg,
          asNew: AsNewArg,
          model: ModelArg,
          expect: ExpectArg,
        }),
        returns: Changed,
        undo: Before,
        progress: linear,
        roles: ['image'],
        examples: [
          { args: { image: 'hub://resources/uploads/2026-12-03/room.jpg', prompt: 'Make the sofa deep blue velvet. Keep the room, the light and everything else exactly as they are.' } },
          { args: { image: 'rec_01JIMG0000000000000000000', prompt: 'Do what each numbered note says; change nothing else.', markup: 'hub://resources/markup/2026-12-03/mk_01.json' }, note: 'The person marked the picture in the chat.' },
        ],
        status: phases('Editing a picture…', 'Edited {output.image.title}', 'Editing a picture failed', 'Editing pictures'),
        effects: WRITE,
        ungrouped: true,
        tags: ['images', 'write'],
      }),
      variations: fn({
        group: 'images',
        deps: KEEP,
        description: 'Make new takes on a picture with an image model: new images (each with the picture as its parent) that keep its subject and style and change details, a little or a lot. Returns the new images, the model and the cost.',
        instructions: [
          'Use it when the person wants other versions to choose from ("make three different versions of this"). `count` defaults to 3. `change`: a little (default: same subject and layout, details differ) or a lot (a fresh take on the same idea). `prompt` adds what should differ ("in autumn colors").',
          'To change one picture in place use images/edit instead.',
          SPEND_WORDS,
        ].join(' '),
        args: g.obj({
          image: PictureArg,
          count: g.field(g.optional(g.num({ min: 1, max: 4, whole: true })), { docs: 'How many (default 3).' }),
          change: g.field(g.optional(g.enum(['a little', 'a lot'])), { docs: 'a little (default) or a lot.' }),
          prompt: g.field(g.optional(g.text({ maxLength: 4000 })), { docs: 'What should differ.' }),
          quality: QualityArg,
          model: ModelArg,
        }),
        returns: Made,
        undo: Before,
        progress: linear,
        roles: ['image'],
        examples: [{ args: { image: 'rec_01JIMG0000000000000000000' } }, { args: { image: 'rec_01JIMG0000000000000000000', count: 2, change: 'a lot', prompt: 'at sunset' } }],
        status: phases('Making variations…', 'Made {output.images.length} variation(s)', 'Making variations failed', 'Making variations'),
        effects: WRITE,
        ungrouped: true,
        tags: ['images', 'write'],
      }),
      remove_background: fn({
        group: 'images',
        deps: KEEP,
        description: 'Take the background out of a picture, keeping its subject on a see-through background (a PNG), with an image model. A new version of the same image, or a new image with asNew. Returns it, the picture before, the model and the cost.',
        instructions: [
          'Use it for "take the background off this logo", "cut out the product", "make a sticker of this". The subject is kept unchanged; check the result with hub/resource_send when the edges matter.',
          SPEND_WORDS,
        ].join(' '),
        args: g.obj({ image: PictureArg, asNew: AsNewArg, model: ModelArg, expect: ExpectArg }),
        returns: Changed,
        undo: Before,
        progress: linear,
        roles: ['image'],
        examples: [{ args: { image: 'hub://resources/uploads/2026-12-03/logo.png' } }],
        status: phases('Removing the background…', 'Removed the background of {output.image.title}', 'Removing the background failed', 'Removing backgrounds'),
        effects: WRITE,
        ungrouped: true,
        tags: ['images', 'write'],
      }),
      transform: fn({
        group: 'images',
        deps: KEEP,
        description: 'Crop, resize, rotate, flip, convert (png, jpeg, webp) or compress a picture, without a model: free and instant. The ops run in order. A new version of the same image, or a new image with asNew.',
        instructions: [
          'Use it for any change of size, shape, turn or file type ("crop to the left half", "make it 512 wide", "as a jpeg under 300 KB"). `ops` is a list, each with `op` and its fields: crop with `box` [left, top, right, bottom] as fractions (or pixels with unit: pixels); resize with width and/or height (and fit); rotate with degrees; flip with direction; convert with format; compress with quality.',
          'See-through parts are kept, except in jpeg. Marks saved on the image move with a crop, turn or flip. Never use an image model for these.',
        ].join(' '),
        args: g.obj({ image: PictureArg, ops: g.field(g.list(OpShape, { minLength: 1, maxLength: 12 }), { docs: 'The ops, in order.' }), asNew: AsNewArg, expect: ExpectArg }),
        returns: Kept,
        undo: Before,
        examples: [
          { args: { image: 'rec_01JIMG0000000000000000000', ops: [{ op: 'crop', box: [0, 0, 0.5, 1] }] }, note: 'The left half.' },
          { args: { image: 'rec_01JIMG0000000000000000000', ops: [{ op: 'resize', width: 512 }, { op: 'convert', format: 'jpeg', quality: 80 }], asNew: true } },
        ],
        status: phases('Changing {args.image}…', 'Changed {output.image.title}', 'Changing {args.image} failed', 'Changing pictures'),
        effects: WRITE,
        // picture work (sharp) that needs nothing of this instance (images are hub records): on worker replicas when there are some
        routing: { to: 'replicas' },
        tags: ['images', 'write'],
      }),
      mark: fn({
        group: 'images',
        deps: KEEP,
        description: 'Draw marks on a picture to show the person something (circle a thing, point an arrow, pin a numbered note, label a part), saved as a named markup layer on the image; the picture itself is not changed. Returns the image and the layer, with the numbered notes.',
        instructions: [
          'Use it to answer "where is…", "which ones are the same", "what should I fix" by showing it on the picture. Look at the picture first (hub/resource_send) so the marks land in the right place. Points are [x, y] fractions of the picture from its top left: a box or ellipse takes two opposite corners, an arrow its tail then its head, a pin or text one point. Give each mark a `note`; they are numbered in order.',
          '`name` names the layer (default "Notes"); marking again with the same name replaces it, and empty `shapes` removes it. A picture not yet in the library is kept there first. The person sees the marks over the picture in the card.',
        ].join(' '),
        args: g.obj({
          image: PictureArg,
          shapes: g.field(g.list(ShapeShape, { maxLength: 200 }), { docs: 'The marks.' }),
          name: g.field(g.optional(g.text({ minLength: 1, maxLength: 120 })), { docs: 'The layer\'s name (default "Notes").' }),
          expect: ExpectArg,
        }),
        returns: g.obj({ image: ImageView, markup: g.optional(LayerShape), notes: g.list(g.text()) }),
        undo: Before,
        examples: [{
          args: { image: 'rec_01JIMG0000000000000000000', name: 'Cracks', shapes: [{ id: 's1', kind: 'ellipse', points: [[0.12, 0.40], [0.30, 0.58]], note: 'The crack runs along the joint here.' }, { id: 's2', kind: 'arrow', points: [[0.70, 0.20], [0.55, 0.35]], note: 'Water gets in from above.' }] },
        }],
        status: phases('Marking {args.image}…', 'Marked {output.image.title}', 'Marking {args.image} failed', 'Marking pictures'),
        effects: WRITE,
        ungrouped: true,
        tags: ['images', 'write'],
      }),
      flatten: fn({
        group: 'images',
        deps: KEEP,
        description: 'Draw marks into a picture for good (the marks become part of it), without a model. By default a new image, so the original stays clean; asNew false makes it a new version instead.',
        instructions: 'Use it when the person wants a picture with the marks on it to send or download ("give me the screenshot with the arrows drawn in"). `markup` is a saved layer\'s name, a markup uri, or the marks themselves.',
        args: g.obj({ image: PictureArg, markup: g.field(MarkupInput, { docs: MARKUP_DOCS }), asNew: g.field(g.optional(g.bool()), { docs: 'false makes it a new version of the same image (default true: a new image).' }), expect: ExpectArg }),
        returns: Kept,
        undo: Before,
        examples: [{ args: { image: 'rec_01JIMG0000000000000000000', markup: 'Notes' } }],
        status: phases('Drawing marks into {args.image}…', 'Drew marks into {output.image.title}', 'Drawing marks failed', 'Drawing marks'),
        effects: WRITE,
        // picture work (sharp) that needs nothing of this instance (images are hub records): on worker replicas when there are some
        routing: { to: 'replicas' },
        tags: ['images', 'write'],
      }),
      save: fn({
        group: 'images',
        deps: KEEP,
        description: 'Keep a picture in the person\'s images library: any hub resource (an attached picture, a rendered page, a downloaded image). Returns the new image.',
        instructions: 'Use it only when the person wants to keep a picture ("save this to my images"). Pictures attached to chats are not in the library until saved; other images fns take hub resource uris directly, so there is no need to save first.',
        args: g.obj({
          uri: g.field(g.text({ minLength: 1 }), { docs: 'The picture\'s hub resource uri.' }),
          title: g.field(g.optional(g.text({ minLength: 1, maxLength: 200 })), { docs: 'Its title (the file\'s name when left out).' }),
          about: g.field(g.optional(g.text({ maxLength: 500 })), { docs: 'One line on what it is.' }),
          tags: g.field(g.optional(g.list(g.text({ minLength: 1, maxLength: 40 }))), { docs: 'Short lowercase labels.' }),
        }),
        returns: g.obj({ image: ImageView }),
        undo: Before,
        examples: [{ args: { uri: 'hub://resources/uploads/2026-12-03/photo.jpg', title: 'Garden in May' } }],
        status: phases('Saving {args.uri}…', 'Saved {output.image.title}', 'Saving {args.uri} failed', 'Saving pictures'),
        effects: WRITE,
        tags: ['images', 'write'],
      }),
      read: fn({
        group: 'images',
        description: 'One image\'s details without its bytes: the current (or an earlier) version\'s picture uri and size, what made it, how many versions it has, and its saved markup layers with their numbered notes.',
        instructions: 'Use it to learn about an image before changing it. To look at the picture itself, call hub/resource_send with its uri (or hub/image_read with a question when you can\'t see pictures). `version` reads an earlier version (images/versions lists them).',
        args: g.obj({ image: IdArg, version: g.field(g.optional(g.num({ min: 1, whole: true })), { docs: 'An earlier version.' }) }),
        returns: g.obj({ image: ImageView, version: g.num({ min: 1, whole: true }), uri: g.text(), versions: g.num({ min: 1, whole: true }), prompt: g.optional(g.text()), markups: g.list(LayerShape), notes: g.list(g.text()) }),
        deps: { versions: hub.fns.record_versions },
        examples: [{ args: { image: 'rec_01JIMG0000000000000000000' } }],
        status: phases('Reading {args.image}…', 'Read {output.image.title}', 'Reading {args.image} failed', 'Reading images'),
        effects: READ,
        tags: ['images', 'read'],
      }),
      list: fn({
        group: 'images',
        description: 'The person\'s images, newest change first, optionally only those with a tag or of one origin (generated, edited, imported, uploaded).',
        instructions: 'Use it to see what the person has ("my pictures from last week"). To find one by what it shows, use images/search. `library` shared lists the copies people shared with everyone. Page with `cursor`.',
        args: g.obj({
          tag: g.field(g.optional(g.text({ minLength: 1 })), { docs: 'Only images with this tag.' }),
          origin: g.field(g.optional(Origin), { docs: 'Only images that came this way.' }),
          library: LibraryArg,
          limit: g.field(g.optional(g.num({ min: 1, max: 50, whole: true })), { docs: 'How many (default 20).' }),
          cursor: g.field(g.optional(g.text()), { docs: 'From a previous page.' }),
        }),
        returns: g.obj({ items: g.list(ImageView), cursor: g.optional(g.text()) }),
        examples: [{ args: {} }, { args: { origin: 'generated', limit: 10 } }],
        status: phases('Listing images…', 'Listed images', 'Listing images failed', 'Listing images'),
        effects: READ,
        tags: ['images', 'read'],
      }),
      search: fn({
        group: 'images',
        description: 'Find the person\'s images by words (title, about line, prompts) and by meaning, including by what the pictures themselves show where the hub has a picture index. Best match first.',
        instructions: 'Use it when the person refers to a picture by what it shows or is for ("the one with the red car", "the logo drafts"). Each hit says whether it matched by its words or by the picture.',
        args: g.obj({
          query: g.field(g.text({ minLength: 1 }), { docs: 'What to look for.' }),
          tag: g.field(g.optional(g.text({ minLength: 1 })), { docs: 'Only images with this tag.' }),
          origin: g.field(g.optional(Origin), { docs: 'Only images that came this way.' }),
          library: LibraryArg,
          limit: g.field(g.optional(g.num({ min: 1, max: 30, whole: true })), { docs: 'How many (default 10).' }),
        }),
        returns: g.obj({ hits: g.list(g.obj({ image: ImageView, by: g.enum(['words', 'picture']) })) }),
        deps: { searchResources: hub.fns.search_resources },
        examples: [{ args: { query: 'red car by the sea' } }],
        status: phases('Searching images for {args.query}…', 'Searched images for {args.query}', 'Searching images failed', 'Searching images'),
        effects: READ,
        tags: ['images', 'read'],
      }),
      models: fn({
        group: 'images',
        description: 'The image models the person may use for a picture call, each with its estimated cost for one picture and how it takes an edit\'s painted area (a real mask, described, or not at all). No model is called.',
        instructions: 'The Images page\'s model picker reads it. Use it only when the person asks which image models there are or what one costs.',
        args: g.obj({
          quality: QualityArg,
          size: g.field(g.optional(g.text({ pattern: '^\\d{2,5}x\\d{2,5}$' })), { docs: 'The size to price (default 1024x1024).' }),
          edit: g.field(g.optional(g.bool()), { docs: 'Price an edit with a painted area (default a new picture).' }),
        }),
        returns: ModelPrices,
        roles: ['image'],
        visibility: 'user',
        examples: [{ args: {} }, { args: { quality: 'high', edit: true } }],
        status: phases('Pricing image models…', 'Priced image models', 'Pricing image models failed', 'Pricing image models'),
        effects: { mode: 'read' as const, free: true },
        tags: ['images', 'read'],
      }),
      versions: fn({
        group: 'images',
        description: 'An image\'s versions, newest first: each with its number, what made it (step, prompt, model, cost), who or which run, when, and its picture\'s uri and size.',
        instructions: 'Use it when the person asks what changed or wants an earlier picture back. Bring one back with images/revert; make a new image from one with images/copy and `version`.',
        args: g.obj({ image: IdArg, limit: g.field(g.optional(g.num({ min: 1, max: 50, whole: true })), { docs: 'How many (default 20).' }) }),
        returns: g.obj({
          items: g.list(g.obj({
            version: g.num({ min: 1, whole: true }), change: g.text(), kind: g.optional(StepKind), prompt: g.optional(g.text()), model: g.optional(g.text()), cost: g.optional(g.num({ min: 0 })),
            at: g.timestamp(), by: g.optional(g.text()), run: g.optional(g.text()), uri: g.optional(g.text()), width: g.optional(g.num()), height: g.optional(g.num()),
          })),
        }),
        deps: { versions: hub.fns.record_versions },
        examples: [{ args: { image: 'rec_01JIMG0000000000000000000' } }],
        status: phases('Listing versions of {args.image}…', 'Listed versions of {args.image}', 'Listing versions failed', 'Listing versions'),
        effects: READ,
        tags: ['images', 'read'],
      }),
      revert: fn({
        group: 'images',
        description: 'Bring back an earlier version of an image (its picture, title and marks) as its newest version; nothing is lost, the version it replaces stays in the history.',
        instructions: 'Use it when the person wants an earlier picture back ("go back to the first one"). Find the number with images/versions.',
        args: g.obj({ image: IdArg, version: g.field(g.num({ min: 1, whole: true }), { docs: 'The version to bring back.' }) }),
        returns: Kept,
        undo: Before,
        deps: { versions: hub.fns.record_versions },
        examples: [{ args: { image: 'rec_01JIMG0000000000000000000', version: 1 } }],
        status: phases('Reverting {args.image} to version {args.version}…', 'Reverted {output.image.title}', 'Reverting {args.image} failed', 'Reverting images'),
        effects: WRITE,
        tags: ['images', 'write'],
      }),
      remove: fn({
        group: 'images',
        description: 'Delete an image from the person\'s library (undo brings it back, with its history).',
        instructions: 'Use it only when the person asks to delete a picture. Say which one you removed.',
        args: g.obj({ image: IdArg }),
        returns: g.obj({ removed: g.bool(), title: g.text() }),
        undo: Before,
        examples: [{ args: { image: 'rec_01JIMG0000000000000000000' } }],
        status: phases('Deleting {args.image}…', 'Deleted {output.title}', 'Deleting {args.image} failed', 'Deleting images'),
        effects: { mode: 'delete', writes: ['images/Image'] },
        tags: ['images', 'delete'],
      }),
      copy: fn({
        group: 'images',
        description: 'Make a new image of the person\'s from an image (one of theirs, a version of one, or a copy in the shared library), which they can then change. Returns the new image.',
        instructions: 'Use it to start a new picture from an old one, or when the person wants to change a picture from the shared library ("make me a copy of the shared logo"). `version` copies an earlier version.',
        args: g.obj({ image: IdArg, version: g.field(g.optional(g.num({ min: 1, whole: true })), { docs: 'An earlier version to copy.' }), title: g.field(g.optional(g.text({ minLength: 1, maxLength: 200 })), { docs: 'The copy\'s title.' }) }),
        returns: g.obj({ image: ImageView }),
        undo: Before,
        deps: { versions: hub.fns.record_versions, ...KEEP },
        examples: [{ args: { image: 'rec_01JSIM0000000000000000000', title: 'Our logo' } }],
        status: phases('Copying {args.image}…', 'Copied to {output.image.title}', 'Copying {args.image} failed', 'Copying images'),
        effects: { mode: 'write', writes: ['images/Image'], reads: ['images/Image', 'images/SharedImage'] },
        tags: ['images', 'write'],
      }),
      share: fn({
        group: 'images',
        description: 'Share a copy of one of the person\'s images into the shared library, where everyone who uses images can find, look at and copy it. Sharing the same image again updates its shared copy.',
        instructions: 'Use it only when the person asks to share a picture with others. The shared copy is separate: later changes to their own image are not seen until they share it again, and others change only their own copies (images/copy). images/unshare takes it away.',
        args: g.obj({ image: IdArg }),
        returns: g.obj({ shared: ImageView, updated: g.bool() }),
        undo: SharedBefore,
        examples: [{ args: { image: 'rec_01JIMG0000000000000000000' } }],
        status: phases('Sharing {args.image}…', 'Shared {output.shared.title}', 'Sharing {args.image} failed', 'Sharing images'),
        effects: { mode: 'write', writes: ['images/SharedImage'], reads: ['images/Image'] },
        tags: ['images', 'write'],
      }),
      unshare: fn({
        group: 'images',
        description: 'Take a shared copy out of the shared library (only the person who shared it can). Their own image is not touched.',
        instructions: '`image` is the shared copy\'s id, or the id of the person\'s own image it was shared from.',
        args: g.obj({ image: IdArg }),
        returns: g.obj({ removed: g.bool(), title: g.text() }),
        undo: SharedBefore,
        examples: [{ args: { image: 'rec_01JSIM0000000000000000000' } }],
        status: phases('Unsharing {args.image}…', 'Unshared {output.title}', 'Unsharing {args.image} failed', 'Unsharing images'),
        effects: { mode: 'delete', writes: ['images/SharedImage'], reads: ['images/Image'] },
        tags: ['images', 'delete'],
      }),
    },
  })
  .with(({ fns }) => ({
    context: {
      guide: context({
        description: 'How to make, edit, mark up, transform, find and share pictures in the person\'s images library, and what each costs.',
        content: [
          '# Images',
          '',
          'An image is a picture the person keeps in their images library. Every change is a new version of the same image (its history), unless `asNew` makes a new image. Every images fn that takes a picture takes an image id (rec_…) or any hub resource uri (an attached picture, a rendered page), so there is no need to save a picture before working on it.',
          '',
          '## Looking at pictures',
          '',
          'There is no images fn to describe a picture. Look at one yourself with hub/resource_send and its uri; when you can\'t see pictures (it comes as an `<image id>` block), ask about it with hub/image_read. Look only when you need to: each look costs prompt room.',
          '',
          '## Making and changing (an image model; costs money)',
          '',
          '- images/generate: new pictures from a description. Describe the whole picture: subject, setting, style, colors, light, mood, any words in it (quoted). aspect or size sets the shape (square 1024 by default); background transparent for logos and stickers; references to copy a subject or style.',
          '- images/edit: change one picture. Say what to change and what must stay. Pass the person\'s marks as `markup`.',
          '- images/variations: new takes on one picture (3 by default), a little or a lot different.',
          '- images/remove_background: the subject on a see-through background.',
          '',
          'Each estimates its cost first. When the estimate is over the admin\'s limit, the result has `waiting` instead of pictures: tell the person what it will cost and end your turn; once they agree it runs and its card shows the pictures. quality low is cheapest (for rough versions), medium is the default, high costs most. While a person watches a single picture being made, the drafts the model streams show under the call as it forms; when several are made at once, or nobody is watching, only the finished pictures show.',
          '',
          '## Marks',
          '',
          'Marks are drawn on a picture as fractions of its width and height (0 to 1 from the top left): pen, arrow, box, ellipse, text, pin, the kind named for painting (the area an edit may change), erase and crop. When the person marks a picture in the chat, its message has a <markup> block under the picture with numbered notes and a uri: pass that uri as images/edit\'s `markup` and do what the notes say. A painted area becomes a real mask on models that take one (`how.mask` real): the change stays inside it; on others the model sees only a marked copy and the notes, and the change may spill outside (say so when it did).',
          '',
          'images/mark draws marks to show the person something (where a thing is, which parts match); look at the picture first so they land right. It saves them as a named layer and leaves the picture as it is. images/flatten draws marks into a picture for good.',
          '',
          '## Free changes (no model)',
          '',
          'images/transform crops, resizes, rotates, flips, converts (png, jpeg, webp) and compresses, in order, for free. Never use an image model for these.',
          '',
          '## The library',
          '',
          'images/list and images/search (by words, and by what the pictures show) find images; images/read gives one\'s details and layers; images/versions its history; images/revert brings a version back; images/copy starts a new image from one; images/remove deletes one. Pictures attached to chats are not in the library until images/save keeps them (only when the person asks). images/share puts a copy in the shared library for everyone; images/copy makes a shared one the person\'s own.',
          '',
          '## In documents',
          '',
          'An artifacts document or deck shows a library image with ![a caption](images:<id>), always its current picture.',
        ].join('\n'),
        fns: [fns.generate, fns.edit, fns.variations, fns.remove_background, fns.transform, fns.mark, fns.search],
        tags: ['images'],
      }),
      basics: context({
        title: 'Images',
        description: 'Making, changing and keeping pictures in the person\'s images library.',
        summary: 'For a picture to make or change, use images/generate or images/edit (they cost money); crop, resize and convert free with images/transform; look at pictures with hub/resource_send.',
        content: [
          'An **image** (the images system) is a picture the person keeps in their images library, with every version kept. images/generate makes pictures from words and images/edit changes one (pass the person\'s marks as `markup`); both use an image model and cost money, and ask the person first when the cost is over the admin\'s limit. images/transform crops, resizes, rotates and converts for free. images/mark draws marks to show the person something.',
          'To look at a picture use hub/resource_send (hub/image_read when you can\'t see pictures). Load images/guide before the first one.',
        ].join('\n'),
        fns: [fns.generate, fns.edit],
        tags: ['images'],
        inject: { into: [agents.startingWith(hub.fns.chat)] },
      }),
    },
  }));

/** The images contract's type. */
export type ImagesContract = typeof images;
