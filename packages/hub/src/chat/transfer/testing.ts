/**
 * Small exports in the shapes ChatGPT and Claude give (`conversations.json`), for the import's tests: each with the
 * parts an import has to leave out or reshape (a ChatGPT branch that was edited away, tool calls and their output,
 * hidden messages, thoughts, citation marks; Claude's thinking, attached files and their text).
 */

/** ChatGPT's `create_time` for a day in 2024, plus some seconds. */
const t = (seconds: number): number => 1_709_460_000 + seconds;

/** One ChatGPT node. */
function node(id: string, parent: string | null, children: string[], message: Record<string, unknown> | null): Record<string, unknown> {
  return { id, parent, children, message };
}

/** One ChatGPT message. */
function said(id: string, role: string, at: number, content: Record<string, unknown>, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { id, author: { role, name: null, metadata: {} }, create_time: at, update_time: null, content, status: 'finished_successfully', end_turn: true, weight: 1, metadata: {}, recipient: 'all', channel: null, ...extra };
}

const text = (...parts: string[]): Record<string, unknown> => ({ content_type: 'text', parts });

/**
 * A ChatGPT export of two conversations: the first was edited (its first answer has a branch that isn't shown), used
 * a tool and thought before answering; the second has a picture, a hidden system message and a citation mark.
 */
export function chatgptExport(): unknown[] {
  return [
    {
      title: 'Tomato garden plan', create_time: t(0), update_time: t(400), conversation_id: 'c-tomato', current_node: 'a3', default_model_slug: 'gpt-4o',
      mapping: {
        root: node('root', null, ['sys'], null),
        sys: node('sys', 'root', ['u1'], said('sys', 'system', t(0), text(''), { metadata: { is_visually_hidden_from_conversation: true } })),
        u1: node('u1', 'sys', ['a1-old', 'a1'], said('u1', 'user', t(10), text('How far apart should I plant tomatoes?'))),
        'a1-old': node('a1-old', 'u1', [], said('a1-old', 'assistant', t(20), text('An answer that was regenerated away.'))),
        a1: node('a1', 'u1', ['u2'], said('a1', 'assistant', t(30), text('About 60 cm apart, in rows 1 m apart.'))),
        u2: node('u2', 'a1', ['call'], said('u2', 'user', t(100), text('What is the weather in Lisbon this week?'))),
        call: node('call', 'u2', ['tool'], said('call', 'assistant', t(110), { content_type: 'code', language: 'unknown', text: 'search("lisbon weather")' }, { recipient: 'web' })),
        tool: node('tool', 'call', ['think'], said('tool', 'tool', t(120), { content_type: 'tether_browsing_display', result: 'sunny' })),
        think: node('think', 'tool', ['a2'], said('think', 'assistant', t(125), { content_type: 'thoughts', thoughts: [{ summary: 'Reading the forecast', content: 'It says sunny all week.' }] })),
        a2: node('a2', 'think', ['u3'], said('a2', 'assistant', t(130), text('Sunny all week \ue200cite\ue202turn0search0\ue201, around 20 °C.'))),
        u3: node('u3', 'a2', ['a3'], said('u3', 'user', t(300), text('Thanks!'))),
        a3: node('a3', 'u3', [], said('a3', 'assistant', t(310), text('You\'re welcome.'))),
      },
    },
    {
      title: '', create_time: t(1_000), update_time: t(1_100), id: 'c-photo', current_node: 'p2',
      mapping: {
        p0: node('p0', null, ['p1'], null),
        p1: node('p1', 'p0', ['p2'], said('p1', 'user', t(1_010), { content_type: 'multimodal_text', parts: [{ content_type: 'image_asset_pointer', asset_pointer: 'file-service://x' }, 'What plant is this leaf from?'] }, { metadata: { attachments: [{ name: 'leaf.jpg' }] } })),
        p2: node('p2', 'p1', [], said('p2', 'assistant', t(1_020), text('It looks like a basil leaf.'))),
      },
    },
  ];
}

/** A Claude export of two conversations: one with thinking and an attached file's text, one with nothing said. */
export function claudeExport(): unknown[] {
  return [
    {
      uuid: 'k-budget', name: 'Monthly budget', created_at: '2024-05-01T09:00:00.000Z', updated_at: '2024-05-01T09:10:00.000Z', account: { uuid: 'acc' },
      chat_messages: [
        { uuid: 'm1', sender: 'human', text: 'Here is my budget, what should I cut?', content: [{ type: 'text', text: 'Here is my budget, what should I cut?' }], created_at: '2024-05-01T09:00:00.000Z', attachments: [{ file_name: 'budget.csv', file_size: 40, file_type: 'text/csv', extracted_content: 'rent,1200\ncoffee,90' }], files: [] },
        { uuid: 'm2', sender: 'assistant', text: '', content: [{ type: 'thinking', thinking: 'Coffee is the easy cut.' }, { type: 'text', text: 'Start with the coffee: 90 a month.' }], created_at: '2024-05-01T09:01:00.000Z', attachments: [], files: [] },
        { uuid: 'm3', sender: 'human', text: 'And this receipt?', content: [], created_at: '2024-05-01T09:05:00.000Z', attachments: [], files: [{ file_name: 'receipt.png' }] },
        { uuid: 'm4', sender: 'assistant', text: 'That one is fine.', created_at: '2024-05-01T09:06:00.000Z', attachments: [], files: [] },
      ],
    },
    { uuid: 'k-empty', name: 'Nothing here', created_at: '2024-05-02T09:00:00.000Z', updated_at: '2024-05-02T09:00:00.000Z', chat_messages: [] },
  ];
}
