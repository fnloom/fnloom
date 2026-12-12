/** The Setup guide's first chats: a message to send, and what it shows about how fnloom works. */

/** One first chat. */
export interface FirstChat {
  readonly title: string;
  readonly message: string;
  /** What sending it shows. */
  readonly shows: string;
}

/** The first chats, in order. */
export const FIRST_CHATS: readonly FirstChat[] = [
  {
    title: 'What can you do here?',
    message: 'What can you do on this hub? List the systems and fns you can use, grouped by what they are for.',
    shows: 'How the agent finds the fns your systems offer.',
  },
  {
    title: 'Remember a preference',
    message: 'Remember that I like short answers that end with a list of next steps.',
    shows: 'A memory becomes context the agent reads in later chats. Find it on the Context page.',
  },
  {
    title: 'Make a fn',
    message: 'Make a fn that takes a list of dates and returns the weekday each one falls on, then try it on next week’s dates.',
    shows: 'The agent writes a fn once, checks it, and saves it to run again without a model. It shows under My fns.',
  },
];
