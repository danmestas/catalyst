import { test } from 'node:test';
import assert from 'node:assert/strict';
import { collectionColorIndex, collectionDotColors, parseTopicInput, formatTopics } from '../../public/organization.js';
import { safeReturnTo } from '../../public/auth-return.js';
import { listContext } from '../../public/library-paging.js';

test('collectionColorIndex is deterministic and matches Kigumi 64-bit UTF-8 byte-fold hash', () => {
  // Verify exact values computed with Rust 64-bit usize wrapping_mul(31).wrapping_add(b) % 6.
  const utf8 = new TextEncoder();
  const rustHashMod6 = name => {
    let acc = 0n;
    for (const b of utf8.encode(name)) {
      acc = BigInt.asUintN(64, acc * 31n + BigInt(b));
    }
    return Number(acc % 6n);
  };
  for (const name of ['Architecture', 'Catalyst Fast', 'Q2 Launch', 'Client / Acme', '日本語', 'a', '']) {
    const idx = collectionColorIndex(name);
    assert.ok(idx >= 0 && idx <= 5);
    assert.equal(idx, rustHashMod6(name.trim()), `hash mismatch for ${JSON.stringify(name)}`);
    const colors = collectionDotColors(name);
    assert.equal(colors.index, idx);
    assert.match(colors.light, /^#[0-9a-f]{6}$/);
    assert.match(colors.dark, /^#[0-9a-f]{6}$/);
  }
});

test('parseTopicInput normalizes, deduplicates, sorts, strips leading #, and enforces limits', () => {
  assert.deepEqual(parseTopicInput(''), { value: [] });
  assert.deepEqual(parseTopicInput('  ,  '), { value: [] });
  assert.deepEqual(
    parseTopicInput('#RFC, Security, qemu-microvm, rfc  v2.1_beta'),
    { value: ['qemu-microvm', 'rfc', 'security', 'v2.1_beta'] },
  );

  // Rejects bad slugs.
  assert.match(parseTopicInput('-leading-dash').error, /Invalid topic/);
  assert.match(parseTopicInput('has/slash').error, /Invalid topic/);
  assert.match(parseTopicInput('a'.repeat(41)).error, /Invalid topic/);

  // Enforces 12-topic cap (12 ok, 13 rejected).
  const twelve = Array.from({ length: 12 }, (_, i) => `t${i}`).join(', ');
  assert.equal(parseTopicInput(twelve).value.length, 12);
  const thirteen = Array.from({ length: 13 }, (_, i) => `t${i}`).join(', ');
  assert.match(parseTopicInput(thirteen).error, /at most 12/);
});

test('formatTopics joins arrays cleanly', () => {
  assert.equal(formatTopics(['a', 'b']), 'a, b');
  assert.equal(formatTopics([]), '');
  assert.equal(formatTopics(null), '');
});

test('safeReturnTo preserves collection, repeatable topics (capped at 12), and project', () => {
  assert.equal(
    safeReturnTo('/?collection=Catalyst+Fast&topic=architecture&topic=c11&project=craft-design-group%2Fcatalyst'),
    '/?collection=Catalyst+Fast&topic=architecture&topic=c11&project=craft-design-group%2Fcatalyst',
  );
  // Caps repeatable topic parameters at 12.
  const many = Array.from({ length: 15 }, (_, i) => `topic=t${i}`).join('&');
  const safe = safeReturnTo('/?' + many);
  const parsed = new URL(safe, 'https://example.test');
  assert.equal(parsed.searchParams.getAll('topic').length, 12);
});

test('listContext distinguishes collection, topics, and project filter changes', () => {
  const base = { view: 'all', q: '', sort: 'recent', collection: '', topics: [], project: '' };
  assert.notEqual(listContext(base), listContext({ ...base, collection: 'Roadmap' }));
  assert.notEqual(listContext(base), listContext({ ...base, topics: ['rfc'] }));
  assert.notEqual(listContext({ ...base, topics: ['rfc'] }), listContext({ ...base, topics: ['rfc', 'security'] }));
  assert.notEqual(listContext(base), listContext({ ...base, project: 'craft-design-group/catalyst' }));
  // Order-insensitive topic list comparison.
  assert.equal(
    listContext({ ...base, topics: ['security', 'rfc'] }),
    listContext({ ...base, topics: ['rfc', 'security'] }),
  );
});
