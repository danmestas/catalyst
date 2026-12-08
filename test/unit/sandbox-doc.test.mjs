import { test } from 'node:test';
import assert from 'node:assert/strict';
import { htmlPagesOf, mimeOf, resolvePath, selectEntry } from '../../public/sandbox-doc.js';

test('resolvePath resolves relative repo paths and rejects external or fragment-only refs', () => {
  assert.equal(resolvePath('styles.css', 'index.html'), 'styles.css');
  assert.equal(resolvePath('./guide.html', 'features/b.html'), 'features/guide.html');
  assert.equal(resolvePath('../index.html#top', 'features/b.html'), 'index.html');
  assert.equal(resolvePath('img/a%20b.png?v=1', 'index.html'), 'img/a b.png');
  assert.equal(resolvePath('https://example.com/x.js', 'index.html'), null);
  assert.equal(resolvePath('//cdn.example.com/x.js', 'index.html'), null);
  assert.equal(resolvePath('#section', 'index.html'), null);
  assert.equal(resolvePath('', 'index.html'), null);
});

test('selectEntry chooses requested HTML page when present, else index.html, else first HTML file', () => {
  const names = ['notes.md', 'features/b.html', 'index.html', 'style.css'];
  assert.equal(selectEntry(names), 'index.html');
  assert.equal(selectEntry(names, 'features/b.html'), 'features/b.html');
  assert.equal(selectEntry(names, 'missing.html'), 'index.html');
  assert.equal(selectEntry(names, 'style.css'), 'index.html');
  assert.equal(selectEntry(['notes.md', 'page.htm']), 'page.htm');
  assert.equal(selectEntry(['notes.md', 'style.css']), null);
  assert.deepEqual(htmlPagesOf(names), ['features/b.html', 'index.html']);
});

test('mimeOf maps known extensions and falls back to application/octet-stream', () => {
  assert.equal(mimeOf('index.html'), 'text/html');
  assert.equal(mimeOf('font.woff2'), 'font/woff2');
  assert.equal(mimeOf('engine.wasm'), 'application/wasm');
  assert.equal(mimeOf('archive.unknown'), 'application/octet-stream');
});
