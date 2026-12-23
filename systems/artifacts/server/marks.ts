/**
 * Slots held aside while a source goes through something that would read `{{…}}` as its own (YAML's braces, Markdown's
 * escapes, a running line's `{title}`): each is a mark of two characters no text has, put back after.
 */
const [OPEN, CLOSE] = ['\uE010', '\uE011'];
/** A mark, with its place in the list of what it stands for. */
export const MARK = /\uE010(\d+)\uE011/g;

/** A slot or block tag as our sources write them: `{{x}}`, `{{money total "EUR"}}`, `{{#each items}}`, `{{else}}`, `{{/each}}`. */
export const TAG = /\{\{\s*(?:#(?:each|if)\s+[A-Za-z_][\w.-]*|\/(?:each|if)|else|@(?:index|number)|(?:[a-z]+\s+)?[A-Za-z_][\w.-]*(?:\s+(?:"[^"{}]*"|'[^'{}]*'|\d{1,2}|[A-Z]{3}))?)\s*\}\}/g;

/** The mark that stands for the tag at a place in the list. */
export const markOf = (index: number): string => `${OPEN}${String(index)}${CLOSE}`;

/** Text without any mark a file came with. */
export const unmarked = (text: string): string => text.replace(/[\uE010\uE011]/g, '');

/** Tags held aside, a mark each. */
export class Marks {
  readonly tags: string[] = [];

  hold(tag: string): string {
    this.tags.push(tag);
    return markOf(this.tags.length - 1);
  }

  /** The tag a mark stands for. */
  tag(index: string): string {
    return this.tags[Number(index)] ?? '';
  }

  /** Text with its marks as the tags again. */
  back(text: string): string {
    return text.replace(MARK, (_mark, index: string) => this.tag(index));
  }

  /**
   * A document or deck with its marks as tags again. In the front matter a value with one is quoted, since a brace
   * starts an object in YAML, and the tag's own quotes are single ones.
   */
  backInSource(source: string): string {
    const end = source.startsWith('---\n') ? source.indexOf('\n---\n') : -1;
    const front = source.slice(0, Math.max(0, end)).split('\n').map((line) => {
      if (!line.includes(OPEN)) { return line; }
      const [, head = '', value = ''] = /^(\s*(?:-\s+)?(?:[\w-]+:\s+)?)([\s\S]*)$/.exec(line) ?? [];
      const quoted = /^"[\s\S]*"$|^'[\s\S]*'$/.test(value) ? value : JSON.stringify(value);
      return `${head}${quoted.replace(MARK, (_mark, index: string) => this.tag(index).replaceAll('"', quoted.startsWith('"') ? '\'' : '"'))}`;
    }).join('\n');
    return `${front}${this.back(source.slice(Math.max(0, end)))}`;
  }
}
