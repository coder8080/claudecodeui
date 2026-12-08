import type { Nodes, Root } from 'mdast';

/**
 * Obsidian-style math for remark-math: `$…$` is a formula inside the line and
 * `$$…$$` is always a display formula on its own line, even when it is written
 * in the middle of a sentence.
 *
 * remark-math gets there with two helpers. It parses single-dollar math, but on
 * its own it would also turn "costs $5 and $7" into a formula, so
 * normalizeDollarMath escapes every `$` that is not a valid delimiter under the
 * Obsidian/pandoc rule before the parser sees it. And it parses `$$x$$` inside a
 * paragraph as inline math, so remarkDisplayDoubleDollar re-tags those nodes as
 * display math for rehype-katex.
 *
 * Code and URLs are never touched: fenced blocks, indented blocks, inline code
 * spans and links written as bare URLs are masked out before any `$` is examined.
 */

/** An opening or closing code fence, per CommonMark: up to 3 spaces of indent. */
const CODE_FENCE_PATTERN = /^ {0,3}(`{3,}|~{3,})/;

/** The indent that starts an indented code block where a block may begin. */
const INDENTED_CODE_PATTERN = /^(?: {4}|\t)/;

/** A blank line, which ends the paragraph any inline math lives in. */
const BLANK_LINE_PATTERN = /\n[ \t]*\n/y;

/**
 * A CommonMark autolink (`<scheme:…>`) or a GFM bare URL. The parser reads
 * every character in one as literal, so an escape added there would end up in
 * the link itself.
 */
const URL_PATTERN = /<[A-Za-z][A-Za-z0-9+.-]{1,31}:[^\s<>]*>|(?:https?:\/\/|www\.)[^\s<]*/gi;

/** A `$` with no backslash right before it, i.e. one remark-math may read as a delimiter. */
const UNESCAPED_DOLLAR_PATTERN = /(?:^|[^\\])\$/;

/** The classes rehype-katex reads as "render in display mode". */
const DISPLAY_MATH_CLASSES = ['language-math', 'math-display'];

/**
 * Used by normalizeDollarMath here and by chat's normalizeLatexDelimiters:
 * marks every character that CommonMark reads as code, so no delimiter inside
 * one is rewritten. Deliberately over-eager in one spot: an indented paragraph
 * inside a loose list is counted as indented code, which only means the math
 * there stays literal — never that prose is mangled.
 */
export function buildMarkdownCodeMask(text: string): Uint8Array {
  const mask = new Uint8Array(text.length);

  let offset = 0;
  let openFence: { marker: string; length: number } | null = null;
  // A blank line (or the document start) is what lets an indented code block begin.
  let blockCanStart = true;
  let inIndentedCode = false;

  for (const line of text.split('\n')) {
    const fence = CODE_FENCE_PATTERN.exec(line);
    let isCode = false;

    if (openFence) {
      isCode = true;
      if (fence && closesFence(openFence, fence[1], line)) {
        openFence = null;
      }
    } else if (fence) {
      openFence = { marker: fence[1][0], length: fence[1].length };
      isCode = true;
      inIndentedCode = false;
      blockCanStart = false;
    } else if (line.trim() === '') {
      blockCanStart = true;
    } else if ((blockCanStart || inIndentedCode) && INDENTED_CODE_PATTERN.test(line)) {
      isCode = true;
      inIndentedCode = true;
      blockCanStart = false;
    } else {
      inIndentedCode = false;
      blockCanStart = false;
    }

    if (isCode) {
      mask.fill(1, offset, offset + line.length);
    }
    offset += line.length + 1;
  }

  maskInlineCodeSpans(text, mask);
  return mask;
}

/** A closing fence uses the same marker, is at least as long and carries no info string. */
function closesFence(open: { marker: string; length: number }, sequence: string, line: string): boolean {
  if (sequence[0] !== open.marker || sequence.length < open.length) {
    return false;
  }
  return line.trim().replace(/^[`~]+/, '').trim() === '';
}

/** Adds each `` ` ``-delimited span outside a code block to the mask. */
function maskInlineCodeSpans(text: string, mask: Uint8Array): void {
  let index = 0;
  while (index < text.length) {
    if (mask[index] || text[index] !== '`') {
      index += 1;
      continue;
    }
    const runEnd = endOfRun(text, index, '`');
    const closeAt = findBacktickRun(text, runEnd, runEnd - index, mask);
    if (closeAt < 0) {
      // No matching run: CommonMark leaves the backticks as literal text.
      index = runEnd;
      continue;
    }
    const spanEnd = closeAt + (runEnd - index);
    mask.fill(1, index, spanEnd);
    index = spanEnd;
  }
}

function endOfRun(text: string, from: number, character: string): number {
  let index = from;
  while (index < text.length && text[index] === character) {
    index += 1;
  }
  return index;
}

/** The next unmasked run of exactly `length` backticks, or -1. */
function findBacktickRun(text: string, from: number, length: number, mask: Uint8Array): number {
  let index = from;
  while (index < text.length) {
    if (mask[index] || text[index] !== '`') {
      index += 1;
      continue;
    }
    const runEnd = endOfRun(text, index, '`');
    if (runEnd - index === length) {
      return index;
    }
    index = runEnd;
  }
  return -1;
}

/**
 * Used by normalizeDollarMath here and by chat's normalizeLatexDelimiters:
 * only whitespace sits between the start of the line and `index`.
 */
export function isLineStart(text: string, index: number): boolean {
  for (let cursor = index - 1; cursor >= 0; cursor -= 1) {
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

/** Adds every URL outside code to the mask: a `$` in a query string is not math. */
function maskUrls(text: string, mask: Uint8Array): void {
  for (const match of text.matchAll(URL_PATTERN)) {
    if (!mask[match.index]) {
      mask.fill(1, match.index, match.index + match[0].length);
    }
  }
}

/** An odd number of backslashes right before `index` escapes the character there. */
function isEscaped(text: string, index: number): boolean {
  let backslashes = 0;
  for (let cursor = index - 1; cursor >= 0 && text[cursor] === '\\'; cursor -= 1) {
    backslashes += 1;
  }
  return backslashes % 2 === 1;
}

function isWhitespace(character: string | undefined): boolean {
  return character === undefined || /\s/.test(character);
}

/** A newline at `index` that starts a blank line, i.e. a paragraph break. */
function startsBlankLine(text: string, index: number): boolean {
  BLANK_LINE_PATTERN.lastIndex = index;
  return BLANK_LINE_PATTERN.test(text);
}

/**
 * The `$$` that closes the run opened before `from`, or -1. A `$$` that opens
 * its line may be a display fence and closes anywhere later; one in the middle
 * of a line is inline math and cannot cross a paragraph break.
 */
function findDoubleDollarClose(text: string, from: number, mask: Uint8Array, isFence: boolean): number {
  for (let index = from; index < text.length; index += 1) {
    if (!isFence && text[index] === '\n' && startsBlankLine(text, index)) {
      return -1;
    }
    if (!mask[index] && text[index] === '$' && text[index + 1] === '$' && !isEscaped(text, index)) {
      return index;
    }
  }
  return -1;
}

/**
 * The `$` that closes a single-dollar formula opened before `from`, or -1.
 *
 * micromark closes text math on the very next run of exactly one `$`, so that
 * run is the only candidate: if it breaks the Obsidian rule (whitespace before
 * it, a digit after it) the opener has no partner, and the run is left for the
 * caller to examine as a possible opener of its own.
 */
function findSingleDollarClose(text: string, from: number, mask: Uint8Array): number {
  let index = from;
  while (index < text.length) {
    if (text[index] === '\n' && startsBlankLine(text, index)) {
      return -1;
    }
    if (mask[index] || text[index] !== '$') {
      index += 1;
      continue;
    }
    const runEnd = endOfRun(text, index, '$');
    if (runEnd - index === 1) {
      const validClose = !isWhitespace(text[index - 1]) && !/\d/.test(text[runEnd] ?? '');
      return validClose ? index : -1;
    }
    index = runEnd;
  }
  return -1;
}

/**
 * Used by chat's <Markdown> and code-editor's MarkdownPreview on the source
 * they hand to remark-math (configured with single-dollar math on): escapes
 * every lone `$` that is not one half of an Obsidian-style `$…$` pair, so a
 * price or a shell variable stays literal text.
 *
 * A pair is valid when the opening `$` is followed by a non-space character,
 * and the closing `$` has a non-space character before it and no digit after.
 * `$$…$$` runs are left exactly as written.
 */
export function normalizeDollarMath(text: string): string {
  if (!text || typeof text !== 'string' || !text.includes('$')) {
    return text;
  }
  try {
    const mask = buildMarkdownCodeMask(text);
    maskUrls(text, mask);
    const escapeAt: number[] = [];

    let index = 0;
    while (index < text.length) {
      if (mask[index] || text[index] !== '$' || isEscaped(text, index)) {
        index += 1;
        continue;
      }

      const runEnd = endOfRun(text, index, '$');
      const runLength = runEnd - index;

      if (runLength === 2) {
        const isFence = isLineStart(text, index);
        const closeAt = findDoubleDollarClose(text, runEnd, mask, isFence);
        if (closeAt >= 0) {
          index = closeAt + 2;
        } else {
          // An unclosed fence (mid-stream, typically) runs to the end of the
          // document in remark-math, so everything after it is raw TeX; an
          // unclosed run inside a line is just literal text.
          index = isFence ? text.length : runEnd;
        }
        continue;
      }
      if (runLength > 2) {
        // Not a delimiter anyone writes; remark-math pairs it only with an equal run.
        index = runEnd;
        continue;
      }

      const closeAt = isWhitespace(text[runEnd]) ? -1 : findSingleDollarClose(text, runEnd, mask);
      if (closeAt < 0) {
        escapeAt.push(index);
        index = runEnd;
        continue;
      }
      index = closeAt + 1;
    }

    if (escapeAt.length === 0) {
      return text;
    }
    let result = '';
    let cursor = 0;
    for (const position of escapeAt) {
      result += text.slice(cursor, position) + '\\';
      cursor = position;
    }
    return result + text.slice(cursor);
  } catch {
    return text;
  }
}

/**
 * Used by chat's <Markdown> to decide whether to wire up remark-math and
 * rehype-katex at all: true when the text, after normalizeDollarMath, still has
 * a `$` the parser may read as a delimiter. A false positive only costs a parse.
 */
export function hasDollarMath(text: string): boolean {
  return UNESCAPED_DOLLAR_PATTERN.test(text);
}

type InlineMathNode = {
  type: 'inlineMath';
  position?: { start: { offset?: number } };
  data?: { hProperties?: Record<string, unknown> } & Record<string, unknown>;
};

/**
 * Used by chat's <Markdown> and code-editor's MarkdownPreview after remark-math:
 * an inline `$$x$$` (one written inside a paragraph) is re-tagged as display
 * math, so rehype-katex renders it as a centered block, as Obsidian does.
 * `$x$` stays inline. Must run on the same source text the parser read, since
 * the delimiter is recovered from the node's offset into it.
 */
export function remarkDisplayDoubleDollar() {
  return (tree: Root, file: { value?: unknown }) => {
    const source = typeof file.value === 'string' ? file.value : String(file.value ?? '');
    const visit = (node: Nodes) => {
      if ((node.type as string) === 'inlineMath') {
        const mathNode = node as unknown as InlineMathNode;
        const offset = mathNode.position?.start.offset;
        if (offset !== undefined && source.startsWith('$$', offset)) {
          mathNode.data = {
            ...mathNode.data,
            hProperties: { ...mathNode.data?.hProperties, className: [...DISPLAY_MATH_CLASSES] },
          };
        }
        return;
      }
      if ('children' in node) {
        node.children.forEach((child) => visit(child as Nodes));
      }
    };
    visit(tree);
  };
}
