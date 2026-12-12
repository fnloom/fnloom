/**
 * The icons the tasks config offers for states, priorities and the rest: names from the app's icon set (the server
 * can't check a name, so the page offers only these; `icons.test.ts` checks each is in the app's set).
 */
export const TASK_ICONS = [
  'circle', 'dot', 'square', 'check', 'success', 'play', 'pause', 'stop', 'clock', 'calendar', 'timeline', 'eye', 'eye-off', 'edit', 'pen',
  'warning', 'error', 'info', 'x', 'shield', 'hand', 'user', 'users', 'cpu', 'sparkles', 'pin', 'link', 'copy', 'tree', 'layers', 'hash',
  'arrow-up', 'arrow-right', 'arrow-up-right', 'chevron-up', 'chevron-down', 'minus', 'plus', 'refresh', 'undo', 'archive', 'inbox', 'mail-open',
  'chat', 'reply', 'search', 'filter', 'bell', 'key', 'gauge', 'progress', 'code', 'file', 'folder', 'book', 'coins', 'brush', 'palette', 'globe', 'database',
] as const;
