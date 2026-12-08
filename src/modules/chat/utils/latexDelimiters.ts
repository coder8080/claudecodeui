import { buildMarkdownCodeMask, isLineStart } from '@/shared/markdownMath';

/**
 * Rewrites the LaTeX math delimiters `\(…\)` and `\[…\]` into the `$…$` and
 * `$$…$$` forms that remark-math actually understands.
 *
 * Models — Codex in particular — emit math with the LaTeX delimiters, but
 * `micromark-extension-math`, which backs remark-math, registers exactly one
 * construct and it sits on `$`. Nothing recognizes `\(`, and because CommonMark
 * reads `\(` and `\[` as backslash escapes the parser eats the backslash, so the
 * reader is left with `(x = …)` instead of a formula.
 *
 * <Markdown> follows Obsidian: `$…$` is inline math and `$$…$$` is always a
 * display equation (see src/shared/markdownMath.ts). So `\(…\)` becomes `$…$`
 * with its content trimmed — a `$` next to whitespace is not a delimiter there —
 * and `\[…\]` becomes `$$`: a fence when it opens its line, an inline `$$…$$`
 * run otherwise, which renders as a display equation all the same.
 *
 * Code is never rewritten: fenced blocks, indented blocks and inline code spans
 * are masked out before any delimiter is matched, so LaTeX quoted as an example
 * stays literal.
 */
/**
 * Every delimiter candidate. `\\` is matched first and discarded so a literal
 * escaped backslash (`\\(`) is never read as an opener.
 */
const LATEX_DELIMITER_PATTERN = /\\\\|\\[()[\]]/g;

/** Cheap bail-out: no opener, nothing to do. Runs on every rendered message. */
const LATEX_OPENER_PATTERN = /\\[([]/;

/** A blank line, which would end the paragraph an inline `$…$` or `$$…$$` run lives in. */
const BLANK_LINE_PATTERN = /\n[ \t]*\n/;

/**
 * Used by streamingMarkdown's boundary search: the line that opens a `\[ … \]`
 * display block, i.e. exactly the block normalizeLatexDelimiters turns into a
 * `$$` fence. The splitter must not cut inside one, or the two halves normalize
 * independently and each renders a stray bracket.
 */
export const LATEX_DISPLAY_OPEN_PATTERN = /^ {0,3}\\\[/;

/** Used by streamingMarkdown: the `\]` that closes such a block, anywhere on the line. */
export const LATEX_DISPLAY_CLOSE_PATTERN = /\\\]/;

type LatexDelimiter = {
  index: number;
  /** The bracket after the backslash, which says whether this opens or closes. */
  bracket: '(' | ')' | '[' | ']';
};

/** A slice of the source to overwrite, in ascending, non-overlapping order. */
type DelimiterEdit = { start: number; end: number; value: string };

/**
 * Used by chat's <Markdown> on every message body, after
 * normalizeInlineCodeFences has settled the code spans this reads.
 */
export function normalizeLatexDelimiters(text: string): string {
  if (!text || typeof text !== 'string' || !LATEX_OPENER_PATTERN.test(text)) {
    return text;
  }
  try {
    const codeMask = buildMarkdownCodeMask(text);
    const edits = planDelimiterEdits(text, codeMask);
    if (edits.length === 0) {
      return text;
    }

    let result = '';
    let cursor = 0;
    for (const edit of edits) {
      result += text.slice(cursor, edit.start) + edit.value;
      cursor = edit.end;
    }
    return result + text.slice(cursor);
  } catch {
    return text;
  }
}

/** Pairs the delimiters left outside code and turns each pair into `$` / `$$` edits. */
function planDelimiterEdits(text: string, mask: Uint8Array): DelimiterEdit[] {
  const delimiters: LatexDelimiter[] = [];
  LATEX_DELIMITER_PATTERN.lastIndex = 0;
  for (let match = LATEX_DELIMITER_PATTERN.exec(text); match; match = LATEX_DELIMITER_PATTERN.exec(text)) {
    if (match[0] !== '\\\\' && !mask[match.index]) {
      delimiters.push({ index: match.index, bracket: match[0][1] as LatexDelimiter['bracket'] });
    }
  }

  const edits: DelimiterEdit[] = [];
  let position = 0;
  while (position < delimiters.length) {
    const open = delimiters[position];
    if (open.bracket !== '(' && open.bracket !== '[') {
      position += 1;
      continue;
    }

    const closingBracket = open.bracket === '(' ? ')' : ']';
    let closePosition = -1;
    for (let candidate = position + 1; candidate < delimiters.length; candidate += 1) {
      if (delimiters[candidate].bracket === closingBracket) {
        closePosition = candidate;
        break;
      }
    }
    if (closePosition < 0) {
      // An unmatched opener is ordinary text (a Windows path, an escaped bracket).
      position += 1;
      continue;
    }

    const close = delimiters[closePosition];
    const content = text.slice(open.index + 2, close.index);
    // A `$` inside would close the `$…$` run being opened (a `$$` the `$$…$$`
    // one), and a code region between the two delimiters means they are not
    // really a pair.
    const breaksDollarRun = open.bracket === '(' ? content.includes('$') : content.includes('$$');
    if (breaksDollarRun || spansCode(mask, open.index, close.index)) {
      position += 1;
      continue;
    }

    // `\[` already at the start of its line becomes a `$$` fence; anywhere else
    // it becomes an inline `$$…$$` run, which still renders as a display
    // equation but does not tear the surrounding list item, table cell or
    // sentence apart.
    const isDisplayBlock = open.bracket === '[' && isLineStart(text, open.index);
    if (isDisplayBlock) {
      edits.push({
        start: open.index,
        end: open.index + 2,
        value: restOfLineIsBlank(text, open.index + 2) ? '$$' : '$$\n',
      });
      edits.push({
        start: close.index,
        end: close.index + 2,
        value: isLineStart(text, close.index) ? '$$' : '\n$$',
      });
    } else if (BLANK_LINE_PATTERN.test(content)) {
      // Inline math cannot cross a paragraph break; leave the pair alone.
      position += 1;
      continue;
    } else if (open.bracket === '(') {
      const formula = content.trim();
      if (!formula) {
        position += 1;
        continue;
      }
      // One edit over the whole pair: the content is trimmed so neither `$`
      // touches whitespace, which would disqualify it as a delimiter.
      edits.push({ start: open.index, end: close.index + 2, value: `$${formula}$` });
    } else {
      // The spaces are stripped again by micromark, and they keep a `$` at the
      // edge of the formula from lengthening the delimiter run.
      edits.push({ start: open.index, end: open.index + 2, value: '$$ ' });
      edits.push({ start: close.index, end: close.index + 2, value: ' $$' });
    }

    position = closePosition + 1;
  }

  return edits;
}

function spansCode(mask: Uint8Array, from: number, to: number): boolean {
  for (let index = from; index < to; index += 1) {
    if (mask[index]) {
      return true;
    }
  }
  return false;
}

/** Only whitespace sits between `from` and the end of its line. */
function restOfLineIsBlank(text: string, from: number): boolean {
  for (let cursor = from; cursor < text.length; cursor += 1) {
    const character = text[cursor];
    if (character === '\n') {
      return true;
    }
    if (character !== ' ' && character !== '\t') {
      return false;
    }
  }
  return true;
}
