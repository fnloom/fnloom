/* eslint-disable @typescript-eslint/consistent-type-assertions, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-assignment -- screenshot fixtures: endpoint bodies read loosely and answers written as the hub's JSON, parsed by the app */
/**
 * The site shots' context: Lumenfield's shared knowledge (the `work` scene: groups with owners, a duplicate and a
 * contradiction the weekly sweep found, suggestions waiting for their owners) and Maya's own memories (`personal`).
 * Served through the web tests' in-memory graph (`ContextGraphDouble`), as the mock hub serves its own.
 */
import { ContextRecord, type ActorId } from '@fnloom/core';
import { ContextGraphDouble } from '../../packages/web/src/context/test/graph.ts';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

type Scene = 'personal' | 'work';

interface Item {
  readonly name: string;
  readonly title: string;
  readonly question?: string;
  readonly when?: string;
  readonly content: string;
  readonly ago: number;
  readonly owner?: string;
  readonly group?: string;
  readonly status?: ContextRecord['status'];
  readonly statusReason?: string;
  readonly duplicate?: { of: string; reason: string; similarity: number };
  readonly contradiction?: { of: string; reason: string; similarity: number };
  readonly origin?: Record<string, unknown>;
  readonly tags?: readonly string[];
}

function record(item: Item, now: number): ContextRecord {
  const local = item.name.split('/').slice(1).join('/');
  return ContextRecord.parse({
    name: item.name, system: item.name.split('/')[0] ?? 'hub', mentions: { context: [], fns: [] }, stale: false, updatedAt: now - item.ago, lastModified: now - item.ago,
    tokens: { full: Math.ceil(item.content.length / 4) + 40, summary: 18 },
    ...(item.owner === undefined ? {} : { owner: item.owner }), ...(item.group === undefined ? {} : { group: item.group }),
    ...(item.status === undefined ? {} : { status: item.status }), ...(item.statusReason === undefined ? {} : { statusReason: item.statusReason }),
    ...(item.duplicate === undefined ? {} : { duplicate: { ...item.duplicate, at: now - 2 * HOUR } }),
    ...(item.contradiction === undefined ? {} : { contradiction: { ...item.contradiction, at: now - 2 * HOUR } }),
    ...(item.origin === undefined ? {} : { origin: item.origin }),
    askedBy: 'person',
    decl: {
      name: local, title: item.title, description: item.content.length > 90 ? `${item.content.slice(0, item.content.lastIndexOf(' ', 88))}…` : item.content, content: item.content, imports: [], fns: [], suggestFns: [], suggest: 'both', visible: 'both', tags: [...(item.tags ?? [])],
      ...(item.question === undefined ? {} : { question: item.question }), ...(item.when === undefined ? {} : { when: item.when }),
    },
  });
}

const doc = (uri: string): Record<string, unknown> => ({ type: 'resource', uri, version: '4', copy: 'live' });
const memory = (author: string): Record<string, unknown> => ({ type: 'memory', scope: { to: 'everyone' }, author });

const WORK: readonly Item[] = [
  {
    name: 'resource/returns-policy-4c', title: 'Returns policy', question: 'How long do customers have to return an item?', when: 'A customer asks to return or exchange something.',
    content: 'Unworn items can be returned within 30 days of delivery for a full refund. Final-sale items can’t be returned.', ago: 3 * DAY, owner: 'act_rosa', group: 'support/returns',
    origin: doc('fs://shared/support/returns-policy.md'),
    contradiction: { of: 'memory/holiday-returns-8a', reason: 'One says 30 days from delivery; the other says gifts bought Nov 1 to Dec 24 can come back until Jan 31.', similarity: 0.86 },
  },
  {
    name: 'memory/holiday-returns-8a', title: 'Holiday returns', question: 'How long do customers have to return a gift?', when: 'A return of something bought for the holidays.',
    content: 'Anything bought Nov 1 to Dec 24 can be returned until Jan 31.', ago: 9 * HOUR, owner: 'act_sam', group: 'support/returns', origin: memory('act_sam'),
    contradiction: { of: 'resource/returns-policy-4c', reason: 'One says 30 days from delivery; the other says gifts bought Nov 1 to Dec 24 can come back until Jan 31.', similarity: 0.86 },
  },
  {
    name: 'resource/refund-steps-2e', title: 'How to refund an order', question: 'How do I refund an order?', when: 'Someone asks for a refund or a charge looks wrong.',
    content: 'Find the order, check it was paid, refund to the original card, then mark the order refunded. Over $500 goes to Maya.', ago: 12 * DAY, owner: 'act_rosa', group: 'support/refunds',
    origin: doc('fs://shared/support/refunds.md'),
    duplicate: { of: 'memory/refunds-howto-91', reason: 'Both explain the same refund steps, with the same $500 limit.', similarity: 0.94 },
  },
  {
    name: 'memory/refunds-howto-91', title: 'Refunds, step by step', question: 'How do I refund an order?', when: 'A refund.',
    content: 'Refund to the original card and mark it refunded; anything over $500 needs Maya.', ago: 2 * DAY, owner: 'act_rosa', group: 'support/refunds', origin: memory('act_rosa'),
    duplicate: { of: 'resource/refund-steps-2e', reason: 'Both explain the same refund steps, with the same $500 limit.', similarity: 0.94 },
  },
  {
    name: 'resource/shipping-times-7b', title: 'Shipping times', question: 'When will my order arrive?', when: 'A customer asks where their order is or when it ships.',
    content: 'Orders ship within 1 business day. Ground: 3 to 5 days. Expedited: 2 days. Alaska and Hawaii: add 3 days.', ago: 20 * DAY, owner: 'act_rosa', group: 'support/shipping',
    origin: doc('fs://shared/support/shipping.md'),
  },
  {
    name: 'resource/size-guide-3d', title: 'Jacket sizing', question: 'Which jacket size should I order?', when: 'A sizing or fit question.',
    content: 'Our jackets run slightly large; most people size down if between sizes. The Ridge Down Parka fits over a fleece.', ago: 34 * DAY, owner: 'act_dev', group: 'product',
    origin: doc('fs://shared/product/size-guide.md'),
  },
  {
    name: 'hub/brand-voice-12', title: 'Brand voice', question: 'How should our emails and posts sound?', when: 'Writing anything a customer reads.',
    content: 'Warm, plain and outdoorsy. Short sentences. No exclamation marks in subject lines.', ago: 41 * DAY, owner: 'act_sam', group: 'marketing',
  },
  {
    name: 'hub/reorder-rules-5f', title: 'Reorder rules', question: 'When do we reorder stock?', when: 'Stock is low or a delivery date is close.',
    content: 'Reorder when stock covers less than 14 days of sales. Northline Supply delivers on the 3rd and 18th.', ago: 6 * DAY, owner: 'act_admin', group: 'operations',
  },
  {
    name: 'memory/price-match-c1', title: 'Black Friday price match', question: 'Do we match competitors’ prices?', when: 'A customer asks for a price match.',
    content: 'We match REI and Backcountry on identical items through Dec 2, with proof of price.', ago: 5 * HOUR, owner: 'act_sam', group: 'support/returns',
    status: 'pending_approval', statusReason: 'Added by Sam in a chat; waiting for the Support owner.', origin: memory('act_sam'),
  },
  {
    name: 'hub/warranty-0a', title: 'Warranty', question: 'What does the warranty cover?', when: 'A broken zipper, a seam, or any defect.',
    content: 'Two years on defects in materials and workmanship. Zippers are replaced free, any time.', ago: 60 * DAY, owner: 'act_rosa', group: 'support/returns',
  },
  {
    name: 'memory/weekly-report-6e', title: 'Weekly report', question: 'What goes in the weekly report?', when: 'Making the Monday report.',
    content: 'Revenue, orders, top 5 products, returns rate and late shipments, every Monday at 8:00 AM.', ago: 15 * DAY, owner: 'act_admin', group: 'operations', origin: memory('act_admin'),
  },
];

const PERSONAL: readonly Item[] = [
  { name: 'memory/answer-style-3a', title: 'How I like answers', question: 'How should answers be written for me?', content: 'Short answers first, details after. Metric units. Link Figma files, don’t paste screenshots.', ago: 2 * DAY, owner: 'act_admin', origin: memory('act_admin') },
  { name: 'memory/invoice-terms-1c', title: 'Invoice terms', question: 'What are my invoice terms?', content: 'Net 30, in USD, day rate $1,200. Late reminders go out 5 days after the due date.', ago: 8 * DAY, owner: 'act_admin', origin: memory('act_admin') },
  { name: 'memory/kestrel-contact-9e', title: 'Kestrel Labs', question: 'Who is my contact at Kestrel Labs?', content: 'Dana Whitfield, Head of Product. The retainer renews in March.', ago: 20 * DAY, owner: 'act_admin', origin: memory('act_admin') },
  { name: 'resource/tidewater-sow-2f', title: 'Tidewater Bank statement of work', question: 'What does the Tidewater contract cover?', content: 'Mobile banking redesign, 3 days a week until Apr 30. Fixed fee for research, day rate after.', ago: 3 * DAY, owner: 'act_admin', origin: doc('fs://work/Clients/Tidewater/sow-2026.pdf') },
  { name: 'memory/travel-4b', title: 'Travel preferences', question: 'How do I like to travel?', content: 'Aisle seats, no red-eyes, hotels within walking distance of the venue.', ago: 30 * DAY, owner: 'act_admin', origin: memory('act_admin') },
  { name: 'memory/focus-hours-7d', title: 'Focus hours', question: 'When should meetings not be booked?', content: 'No calls before 10 AM or on Wednesday afternoons.', ago: 12 * DAY, owner: 'act_admin', origin: memory('act_admin') },
  { name: 'resource/lisbon-conference-5a', title: 'Lisbon conference', question: 'What is the plan for the Lisbon conference?', content: 'Apr 8 to 12. Talk on Apr 10 at 2 PM; dinners with Orchard Studio and Kestrel Labs.', ago: 5 * HOUR, owner: 'act_admin', origin: doc('fs://work/Travel/lisbon-conference.md') },
];

const GROUPS = [
  { id: 'shared', name: 'Lumenfield', owner: 'act_admin', level: 'manage', path: ['Lumenfield'], items: 0, proposals: 0, wellKnown: true },
  { id: 'support', name: 'Support', parent: 'shared', about: 'What the support team answers with.', owner: 'act_rosa', level: 'manage', path: ['Lumenfield', 'Support'], items: 0, proposals: 0, wellKnown: false },
  { id: 'support/returns', name: 'Returns', parent: 'support', owner: 'act_rosa', level: 'manage', path: ['Lumenfield', 'Support', 'Returns'], items: 4, proposals: 2, wellKnown: false },
  { id: 'support/refunds', name: 'Refunds', parent: 'support', owner: 'act_rosa', level: 'manage', path: ['Lumenfield', 'Support', 'Refunds'], items: 2, proposals: 1, wellKnown: false },
  { id: 'support/shipping', name: 'Shipping', parent: 'support', owner: 'act_rosa', level: 'manage', path: ['Lumenfield', 'Support', 'Shipping'], items: 1, proposals: 0, wellKnown: false },
  { id: 'product', name: 'Product', parent: 'shared', owner: 'act_dev', level: 'manage', path: ['Lumenfield', 'Product'], items: 1, proposals: 0, wellKnown: false },
  { id: 'marketing', name: 'Marketing', parent: 'shared', owner: 'act_sam', level: 'manage', path: ['Lumenfield', 'Marketing'], items: 1, proposals: 0, wellKnown: false },
  { id: 'operations', name: 'Operations', parent: 'shared', owner: 'act_admin', level: 'manage', path: ['Lumenfield', 'Operations'], items: 2, proposals: 0, wellKnown: false },
];


/** The open proposals in the work scene: a sweep's fix for the contradiction, its merge of the duplicate, and an owner change. */
function proposals(now: number) {
  const item = (name: string) => {
    const found = WORK.find((one) => one.name === name);
    return { name, title: found?.title ?? name, text: found?.content, question: found?.question, status: found?.status ?? 'active', owner: found?.owner, group: found?.group ?? 'shared', groupPath: ['Lumenfield', 'Support', found?.group === 'support/refunds' ? 'Refunds' : 'Returns'] };
  };
  const view = (input: Record<string, unknown>) => ({ status: 'open', by: 'act_hub', mayDecide: true, createdAt: now - 2 * HOUR, ...input });
  return [
    view({
      id: 'cpr_site_1', kind: 'contradiction', group: 'support/returns', items: ['resource/returns-policy-4c', 'memory/holiday-returns-8a'], sweep: true, decider: 'act_rosa',
      reason: 'Two answers disagree on the return window. The policy document is older; the holiday rule was added this week. Suggest keeping both, with the policy saying when the holiday window applies.',
      evidence: { similarity: 0.86, model: 'anthropic/claude-haiku-5-5', answers: { 'Do they answer the same question?': 0.93, 'Do they disagree?': 0.91 } },
      changes: [{ name: 'resource/returns-policy-4c', patch: { text: 'Unworn items can be returned within 30 days of delivery for a full refund. Gifts bought Nov 1 to Dec 24 can be returned until Jan 31. Final-sale items can’t be returned.' }, before: { text: 'Unworn items can be returned within 30 days of delivery for a full refund. Final-sale items can’t be returned.' } }],
      details: [item('resource/returns-policy-4c'), item('memory/holiday-returns-8a')], allowed: [{ name: 'resource/returns-policy-4c', fields: ['text'] }],
    }),
    view({
      id: 'cpr_site_2', kind: 'merge', group: 'support/refunds', items: ['resource/refund-steps-2e', 'memory/refunds-howto-91'], sweep: true, decider: 'act_rosa',
      reason: 'Both explain how to refund an order with the same steps and the same $500 limit. Keep the document; fold the memory into it.',
      evidence: { similarity: 0.94, model: 'anthropic/claude-haiku-5-5' }, merge: { keep: 'resource/refund-steps-2e', drop: 'memory/refunds-howto-91' },
      changes: [], details: [item('resource/refund-steps-2e'), item('memory/refunds-howto-91')], allowed: [],
    }),
  ];
}

/** The graph for a scene, and its endpoints' answers. */
export function contextOf(owner: ActorId, now: number): (scene: Scene, endpoint: string, body: unknown) => unknown {
  const graphs = {
    work: new ContextGraphDouble(owner, () => now, { records: WORK.map((item) => record(item, now)), links: [] }),
    personal: new ContextGraphDouble(owner, () => now, { records: PERSONAL.map((item) => record(item, now)), links: [] }),
  };
  return (scene, endpoint, body) => {
    const graph = graphs[scene];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- each endpoint's own body
    const data = body as any;
    switch (endpoint) {
      case 'contexts': return graph.list(data);
      case 'contextItem': return graph.item(data.name);
      case 'contextReview': return graph.review.review(data);
      case 'contextMetadata': return graph.review.metadata(data.name);
      case 'listValues': return data?.list === 'contexts' ? graph.values(data.field).slice(0, data.limit ?? 8) : undefined;
      case 'contextProposals': return scene === 'work' ? { items: proposals(now), counts: { contradiction: 1, merge: 1 } } : { items: [], counts: {} };
      case 'contextGroups': return { groups: scene === 'work' ? GROUPS : [] };
      default: return undefined;
    }
  };
}
