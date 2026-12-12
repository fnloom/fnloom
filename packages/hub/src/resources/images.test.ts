import { describe, expect, it } from 'vitest';
import { ResourceUri } from '@fnloom/core';
import { HubImageQuestions, imageBlock, imageSize, PAGES_ASKED } from './images.ts';
import { ALICE, madePdf, resourcesRig, statOf } from './testing.ts';

/** Bytes from numbers and text. */
function b(...parts: Array<number | string>): Uint8Array {
  return new Uint8Array(parts.flatMap((part) => (typeof part === 'number' ? [part] : Array.from(part, (c) => c.charCodeAt(0)))));
}

describe('an image\'s size from its first bytes', () => {
  it('reads PNG, GIF, JPEG and WebP', () => {
    expect(imageSize(b(0x89, 'PNG', 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 'IHDR', 0, 0, 2, 0x80, 0, 0, 1, 0xe0))).toEqual({ width: 640, height: 480 });
    expect(imageSize(b('GIF89a', 0x20, 0x03, 0x58, 0x02))).toEqual({ width: 800, height: 600 });
    // SOI, an APP0 segment of 16 bytes, then a baseline frame: precision, height 300, width 400
    const app0 = [0xff, 0xe0, 0, 16, ...new Array<number>(14).fill(0)];
    expect(imageSize(b(0xff, 0xd8, ...app0, 0xff, 0xc0, 0, 17, 8, 0x01, 0x2c, 0x01, 0x90, 3))).toEqual({ width: 400, height: 300 });
    const vp8x = b('RIFF', 0, 0, 0, 0, 'WEBP', 'VP8X', 10, 0, 0, 0, 0, 0, 0, 0, 0x1f, 0x03, 0, 0x57, 0x02, 0);
    expect(imageSize(vp8x)).toEqual({ width: 800, height: 600 });
  });

  it('reads lossy and lossless WebP, and JPEG frames after fill bytes and restart markers', () => {
    // VP8: the frame's width and height (14 bits each) at bytes 26 and 28
    const vp8 = b('RIFF', 0, 0, 0, 0, 'WEBP', 'VP8 ', 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0x20, 0x03, 0x58, 0x02);
    expect(imageSize(vp8)).toEqual({ width: 800, height: 600 });
    // VP8L: width-1 and height-1 packed in 14 bits each from byte 21
    const bits = (799) | (599 << 14);
    const vp8l = b('RIFF', 0, 0, 0, 0, 'WEBP', 'VP8L', 0, 0, 0, 0, 0x2f, bits & 0xff, (bits >>> 8) & 0xff, (bits >>> 16) & 0xff, (bits >>> 24) & 0xff, 0, 0, 0, 0, 0);
    expect(imageSize(vp8l)).toEqual({ width: 800, height: 600 });
    // another chunk: no size
    expect(imageSize(b('RIFF', 0, 0, 0, 0, 'WEBP', 'ALPH', ...new Array<number>(14).fill(0)))).toBeUndefined();
    // a fill byte and a restart marker before the frame are stepped over
    expect(imageSize(b(0xff, 0xd8, 0xff, 0xff, 0xd0, 0xff, 0xc2, 0, 17, 8, 0x01, 0x2c, 0x01, 0x90, 3, 0, 0, 0))).toEqual({ width: 400, height: 300 });
    // a segment that doesn't start with 0xff: not a JPEG it can read
    expect(imageSize(b(0xff, 0xd8, 0x00, 0xc0, 0, 17, 8, 0x01, 0x2c, 0x01, 0x90, 3, 0, 0))).toBeUndefined();
  });

  it('says nothing for bytes it doesn\'t know', () => {
    expect(imageSize(b('hello world, not an image'))).toBeUndefined();
    expect(imageSize(new Uint8Array())).toBeUndefined();
  });
});

describe('the block a model that can\'t see reads', () => {
  it('names the image, its facts and the one call that asks about it', () => {
    const block = imageBlock({ id: 'hub://resources/uploads/2026-11-23/a "b".png', name: 'a "b".png', mime: 'image/png', size: 10, dimensions: { width: 2, height: 3 }, source: 'attached to a message', answerable: true });
    expect(block).toContain('id="hub://resources/uploads/2026-11-23/a &quot;b&quot;.png" name="a &quot;b&quot;.png" mime="image/png" size="10" width="2" height="3" source="attached to a message"');
    expect(block).toContain('{"image": "hub://resources/uploads/2026-11-23/a \\"b\\".png", "question": "<what you need to know>"}');
    expect(block.endsWith('</image>')).toBe(true);
  });
});

describe('questions about a scan\'s pages', () => {
  it('asks about the first few pages of a long scan, saying which they are and how to ask about another', async () => {
    const r = await resourcesRig();
    const images = new HubImageQuestions({ forms: r.forms, content: r.content, models: r.models });
    const uri = ResourceUri.parse('file://main/long-scan.pdf');
    const page = { kind: 'bitmap', width: 2, height: 2, channels: 1, samples: new Uint8Array([0, 255, 255, 0]) } as const;
    r.raw.serve({ stat: statOf(uri, { format: 'pdf', mime: 'application/pdf' }), bytes: madePdf(Array.from({ length: PAGES_ASKED + 1 }, () => page)) });
    const answer = await images.ask(uri, 'What is on it?', { actor: ALICE });
    expect(r.models.asked.map((one) => one.name)).toEqual(Array.from({ length: PAGES_ASKED }, (_, i) => `long-scan.pdf, page ${i + 1}`));
    expect(answer.image).toEqual({ id: uri, name: 'long-scan.pdf' });
    expect(answer.answer.split('\n\n').at(-1)).toBe(`(That is pages 1, 2, 3, 4 of ${PAGES_ASKED + 1}: ask about another with page set to its number.)`);
    expect(answer.answer).toContain('Page 1: answer about long-scan.pdf, page 1: What is on it?');
  });
});
