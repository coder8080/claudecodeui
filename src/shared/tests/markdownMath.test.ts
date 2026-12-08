import assert from 'node:assert/strict';

import { test } from 'vitest';

import { hasDollarMath, normalizeDollarMath } from '@/shared/markdownMath';

/**
 * normalizeDollarMath leaves valid Obsidian-style pairs alone and escapes every
 * other lone `$`, so remark-math (single-dollar math on) reads prices as text.
 */

test('a valid $…$ pair is left alone', () => {
  assert.equal(normalizeDollarMath('Sum $a+b$ here'), 'Sum $a+b$ here');
  assert.equal(normalizeDollarMath('$x$'), '$x$');
  assert.equal(normalizeDollarMath('$a$ and $b$'), '$a$ and $b$');
});

test('prices are escaped, not paired', () => {
  assert.equal(normalizeDollarMath('It costs $5 and $7 in total.'), String.raw`It costs \$5 and \$7 in total.`);
  assert.equal(normalizeDollarMath('Only $20.'), String.raw`Only \$20.`);
});

test('a $ next to whitespace, or a closer before a digit, is not a delimiter', () => {
  assert.equal(normalizeDollarMath('a $ x$ b'), String.raw`a \$ x\$ b`);
  assert.equal(normalizeDollarMath('a $x $ b'), String.raw`a \$x \$ b`);
  assert.equal(normalizeDollarMath('from $x$5'), String.raw`from \$x\$5`);
});

test('a price before a formula does not swallow it', () => {
  assert.equal(normalizeDollarMath('Paid $5, so $x$ grows'), String.raw`Paid \$5, so $x$ grows`);
});

test('an escaped $ stays as written', () => {
  assert.equal(normalizeDollarMath(String.raw`costs \$5`), String.raw`costs \$5`);
});

test('$ inside code is never touched', () => {
  const fenced = '```sh\necho $HOME\n```';
  assert.equal(normalizeDollarMath(fenced), fenced);
  assert.equal(normalizeDollarMath('Run `echo $PATH` now'), 'Run `echo $PATH` now');
  assert.equal(normalizeDollarMath('Intro\n\n    echo $HOME'), 'Intro\n\n    echo $HOME');
});

test('$ inside a URL is never touched, so the link keeps working', () => {
  const bare = 'Query https://graph.microsoft.com/v1.0/me/messages?$select=subject now';
  assert.equal(normalizeDollarMath(bare), bare);
  const autolink = 'See <https://example.com/items?$top=5> now';
  assert.equal(normalizeDollarMath(autolink), autolink);
  // Prose around the URL is still normalized.
  assert.equal(
    normalizeDollarMath('Paid $5 at www.example.com/$x and $y$'),
    String.raw`Paid \$5 at www.example.com/$x and $y$`,
  );
});

test('$$ runs are left exactly as written, including a $ inside them', () => {
  assert.equal(normalizeDollarMath('Text $$E=mc^2$$ text'), 'Text $$E=mc^2$$ text');
  const block = '$$\na = \\$5\n$$';
  assert.equal(normalizeDollarMath(block), block);
  // Mid-stream: the fence is still open, so what follows is raw TeX.
  assert.equal(normalizeDollarMath('$$\nx = $5'), '$$\nx = $5');
});

test('a single-dollar pair cannot cross a paragraph break', () => {
  assert.equal(normalizeDollarMath('a $x\n\ny$ b'), String.raw`a \$x` + '\n\n' + String.raw`y\$ b`);
  assert.equal(normalizeDollarMath('a $x\ny$ b'), 'a $x\ny$ b');
});

test('hasDollarMath ignores escaped dollars', () => {
  assert.equal(hasDollarMath(String.raw`costs \$5`), false);
  assert.equal(hasDollarMath('Sum $a$'), true);
  assert.equal(hasDollarMath('$a$'), true);
  assert.equal(hasDollarMath('plain text'), false);
});
