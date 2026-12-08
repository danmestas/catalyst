import { test } from 'node:test';
import assert from 'node:assert/strict';
import { diffBundles, diffLines, formatBytes } from '../../public/diff.js';

const enc = new TextEncoder();

test('diffLines returns empty hunks for identical text and normalizes CRLF', () => {
  assert.deepEqual(diffLines('a\nb\n', 'a\r\nb\r\n'), { added: 0, removed: 0, hunks: [] });
});

test('diffLines builds unified hunks with context around additions, deletions, and edits', () => {
  const before = ['line 1', 'line 2', 'line 3', 'old line', 'line 5', 'line 6', 'line 7', 'line 8', 'line 9', 'line 10'].join('\n');
  const after = ['line 1', 'line 2', 'line 3', 'new line', 'extra line', 'line 5', 'line 6', 'line 7', 'line 8', 'line 9', 'line 10'].join('\n');
  const d = diffLines(before, after, { context: 2 });
  assert.equal(d.removed, 1);
  assert.equal(d.added, 2);
  assert.equal(d.hunks.length, 1);
  assert.equal(d.hunks[0].oldStart, 2);
  assert.equal(d.hunks[0].newStart, 2);
  assert.deepEqual(
    d.hunks[0].lines.map(l => `${l.type}:${l.text}`),
    ['ctx:line 2', 'ctx:line 3', 'del:old line', 'add:new line', 'add:extra line', 'ctx:line 5', 'ctx:line 6'],
  );
});

test('diffLines splits distant edits into separate hunks', () => {
  const before = Array.from({ length: 20 }, (_, i) => `row ${i + 1}`);
  const after = [...before];
  after[0] = 'row 1 changed';
  after[19] = 'row 20 changed';
  const d = diffLines(before.join('\n'), after.join('\n'), { context: 2 });
  assert.equal(d.hunks.length, 2);
  assert.equal(d.added, 2);
  assert.equal(d.removed, 2);
});

test('diffBundles summarizes added, modified, removed text files and binary R2 blobs', () => {
  const base = {
    files: {
      'index.html': enc.encode('<h1>Hello</h1>\n<p>v1</p>\n'),
      'keep.css': enc.encode('body { color: black; }\n'),
      'old.txt': enc.encode('bye\n'),
      'photo.png': enc.encode('pointer-1'),
      'unchanged.png': enc.encode('pointer-same'),
    },
    blobs: {
      'photo.png': { sha256: 'a'.repeat(64), size: 2048 },
      'unchanged.png': { sha256: 'c'.repeat(64), size: 512 },
    },
  };
  const target = {
    files: {
      'index.html': enc.encode('<h1>Hello</h1>\n<p>v2</p>\n'),
      'keep.css': enc.encode('body { color: black; }\n'),
      'added.js': enc.encode('console.log(1);\n'),
      'photo.png': enc.encode('pointer-2'),
      'unchanged.png': enc.encode('pointer-same'),
    },
    blobs: {
      'photo.png': { sha256: 'b'.repeat(64), size: 4096 },
      'unchanged.png': { sha256: 'c'.repeat(64), size: 512 },
    },
  };

  const out = diffBundles(base, target);
  assert.equal(out.addedFiles, 1);
  assert.equal(out.modifiedFiles, 2);
  assert.equal(out.removedFiles, 1);
  assert.deepEqual(out.files.map(f => `${f.status}:${f.path}`), [
    'added:added.js',
    'modified:index.html',
    'removed:old.txt',
    'modified:photo.png',
  ]);
  const photo = out.files.find(f => f.path === 'photo.png');
  assert.equal(photo.binary, true);
  assert.equal(photo.oldSize, 2048);
  assert.equal(photo.newSize, 4096);
  const html = out.files.find(f => f.path === 'index.html');
  assert.equal(html.binary, false);
  assert.equal(html.added, 1);
  assert.equal(html.removed, 1);
  assert.equal(formatBytes(2048), '2.0 KB');
});
