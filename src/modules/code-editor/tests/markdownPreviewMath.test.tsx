import assert from 'node:assert/strict';

import { render } from '@testing-library/react';
import { test } from 'vitest';

import MarkdownPreview from '@/modules/code-editor/markdown/MarkdownPreview';

/**
 * The .md file preview follows Obsidian's math rules, same as the chat:
 * `$…$` inline, `$$…$$` always a display equation, prices left as text.
 */

const renderPreview = (content: string): HTMLElement => render(<MarkdownPreview content={content} />).container;

test('$…$ renders inline', () => {
  const container = renderPreview('Sum $a+b$ here');
  assert.equal(container.querySelectorAll('.katex').length, 1);
  assert.equal(container.querySelectorAll('.katex-display').length, 0);
});

test('$$…$$ in the middle of a sentence renders as a display equation', () => {
  const container = renderPreview('Energy $$E = mc^2$$ is conserved.');
  assert.equal(container.querySelectorAll('.katex-display').length, 1);
});

test('dollar amounts stay text', () => {
  const container = renderPreview('It costs $5 and $7 in total.');
  assert.equal(container.querySelectorAll('.katex').length, 0);
  assert.ok(container.textContent?.includes('$5 and $7'));
});
