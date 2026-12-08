import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

const root = resolve(new URL('../..', import.meta.url).pathname);

function slugify(heading) {
  return heading
    .toLowerCase()
    .replace(/[`*_~]/g, '')
    .replace(/[^a-z0-9\s-]/g, '')
    .trim()
    .replace(/\s+/g, '-');
}

function headingSlugs(markdown) {
  const slugs = new Set();
  for (const line of markdown.split('\n')) {
    const m = /^#{1,6}\s+(.+?)\s*$/.exec(line);
    if (m) slugs.add(slugify(m[1]));
  }
  return slugs;
}

test('every relative markdown link in README.md, AGENTS.md, and docs/*.md resolves to an existing file and heading', () => {
  const docFiles = [
    join(root, 'README.md'),
    join(root, 'AGENTS.md'),
    ...readdirSync(join(root, 'docs')).filter(f => f.endsWith('.md')).sort().map(f => join(root, 'docs', f)),
  ];
  const slugCache = new Map();
  const slugsFor = file => {
    if (!slugCache.has(file)) slugCache.set(file, headingSlugs(readFileSync(file, 'utf8')));
    return slugCache.get(file);
  };

  for (const file of docFiles) {
    const text = readFileSync(file, 'utf8');
    // Strip fenced code blocks so code examples are not parsed as links.
    const stripped = text.replace(/```[\s\S]*?```/g, '');
    for (const match of stripped.matchAll(/\[[^\]]+\]\(([^)]+)\)/g)) {
      const raw = match[1].trim();
      if (!raw || raw.startsWith('http://') || raw.startsWith('https://') || raw.startsWith('mailto:')) continue;
      const [pathPart, anchor] = raw.split('#');
      const target = pathPart ? resolve(dirname(file), pathPart) : file;
      assert.equal(existsSync(target), true, `${file}: broken link target ${raw} -> ${target}`);
      if (anchor && target.endsWith('.md')) {
        assert.equal(slugsFor(target).has(anchor), true, `${file}: broken heading anchor #${anchor} in ${target}`);
      }
    }
  }
});
