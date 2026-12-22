/**
 * Reading CHANGELOG.md: which section is a version's, and what its headings are.
 *
 * Pure text in, plain values out, so the release verbs that need it (the one that
 * promotes a commit and the one that deploys it) read it the same way.
 *
 * A heading is a Markdown ATX heading (`## 0.11.0 - 2026-12-20`) on a line of its
 * own, and a line inside a fenced code block is never a heading, however much it
 * looks like one: a changelog entry may quote another changelog.
 *
 * A line is read in time in proportion to its length, whatever it holds: the text
 * comes from a commit, and a long line of blanks must not stall the release.
 */

/** The hashes that open an ATX heading, and the blank that must follow them. */
const ATX_OPENING = /^ {0,3}(#{1,6})[ \t]/;
const FENCE = /^ {0,3}(`{3,}|~{3,})/;

const isBlank = (character) => character === " " || character === "\t";

/**
 * The ATX heading on a line, as `{ level, title }`, or undefined. The title is
 * without the blanks around it and without a closing run of hashes that has a
 * blank before it, so `## 0.11.0 ##` is titled `0.11.0` and `## C#` is `C#`.
 */
function atxHeading(text) {
  const opening = ATX_OPENING.exec(text);
  if (opening === null) return undefined;
  let start = opening[0].length;
  while (start < text.length && isBlank(text[start])) start += 1;
  let end = text.length;
  while (end > start && isBlank(text[end - 1])) end -= 1;
  let hashes = end;
  while (hashes > start && text[hashes - 1] === "#") hashes -= 1;
  if (hashes < end && hashes > start && isBlank(text[hashes - 1])) {
    end = hashes;
    while (end > start && isBlank(text[end - 1])) end -= 1;
  }
  return { level: opening[1].length, title: text.slice(start, end).trim() };
}

/**
 * Every heading in the text, outside fenced code blocks, as
 * `{ level, title, line }` with `line` counted from 0.
 */
export function headingsOf(markdown) {
  const headings = [];
  let fence;
  markdown.split(/\r\n|\r|\n/).forEach((text, line) => {
    const opening = FENCE.exec(text);
    if (fence === undefined) {
      // A backtick fence has no backtick after it on its line: "```x``` y" is code
      // inside a sentence, and opens nothing.
      if (opening && !(opening[1][0] === "`" && text.slice(opening[0].length).includes("`"))) {
        fence = { character: opening[1][0], length: opening[1].length };
        return;
      }
    } else {
      // A fence ends at a line of the same character, at least as long, with nothing after it.
      const closing = FENCE.exec(text);
      if (closing && closing[1][0] === fence.character && closing[1].length >= fence.length && text.trim() === closing[1]) {
        fence = undefined;
      }
      return;
    }
    const heading = atxHeading(text);
    if (heading) headings.push({ ...heading, line });
  });
  return headings;
}

/** Whether a heading's title is the version's: `0.11.0`, `0.11.0 - 2026-12-20` or `[0.11.0]`, never `0.1.0`. */
function titleIsVersion(title, version) {
  const first = /^\[?([^\s\]]+)\]?(?:\s|$)/.exec(title);
  return first !== null && first[1] === version;
}

/**
 * The level of a version's heading, as in `## 0.11.0 - 2026-12-20`. A deeper heading
 * that happens to start with a version, inside another version's entry, cannot stand
 * in for the real one.
 */
export const VERSION_HEADING_LEVEL = 2;

/**
 * The section for `version`: `{ level, title, headings }`, where `headings` are the
 * headings inside it (every heading below the version's own, down to the next
 * heading of the version's level or higher). Returns undefined when the changelog
 * has no level 2 heading for exactly that version.
 */
export function findVersionSection(markdown, version) {
  const headings = headingsOf(markdown);
  const start = headings.findIndex((heading) => heading.level === VERSION_HEADING_LEVEL && titleIsVersion(heading.title, version));
  if (start < 0) return undefined;
  const own = headings[start];
  const inside = [];
  for (const heading of headings.slice(start + 1)) {
    if (heading.level <= own.level) break;
    inside.push(heading);
  }
  return { level: own.level, title: own.title, headings: inside };
}

/**
 * The title of the section's "Release order" heading, or undefined. Any level below
 * the version's counts, in any case. It marks a release that depends on something
 * that must be live first.
 */
export function releaseOrderHeading(section) {
  const found = section?.headings.find((heading) => /^[*_`\s]*release order\b/i.test(heading.title));
  return found?.title;
}
