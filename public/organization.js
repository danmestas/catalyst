/**
 * Shared client helpers for Collections, Topics, and Quarry repo badges.
 * Uses the exact same deterministic 6-color dot hash palette as Kigumi
 * (artifacts_view.rs:collection_dot_color) so every collection carries the
 * same color across Catalyst and Kigumi.
 */

const LIGHT_DOTS = ['#5ba435', '#2d95c4', '#8459d6', '#cc4c87', '#23968b', '#cc7d24'];
const DARK_DOTS = ['#9ad86c', '#5bc8f5', '#b48cff', '#ff7ab8', '#4fd1c5', '#ffb25c'];

const UTF8 = new TextEncoder();

/** Deterministic 0..5 palette index matching Kigumi's 64-bit UTF-8 byte-fold hash. */
export function collectionColorIndex(name) {
  let hash = 0n;
  const bytes = UTF8.encode(String(name || '').trim());
  for (let i = 0; i < bytes.length; i++) {
    hash = BigInt.asUintN(64, hash * 31n + BigInt(bytes[i]));
  }
  return Number(hash % 6n);
}

export function collectionDotColors(name) {
  const idx = collectionColorIndex(name);
  return { light: LIGHT_DOTS[idx], dark: DARK_DOTS[idx], index: idx };
}

/** Parse comma- or whitespace-separated topics into deduplicated lowercase slugs. */
export function parseTopicInput(raw) {
  const parts = String(raw ?? '')
    .split(/[\s,]+/)
    .map(s => s.trim().replace(/^#/, '').toLowerCase())
    .filter(Boolean);
  const out = new Set();
  for (const part of parts) {
    if (!/^[a-z0-9][a-z0-9._-]{0,39}$/.test(part)) {
      return { error: `Invalid topic "${part}". Use 1-40 lowercase letters, digits, dot, underscore, or hyphen.` };
    }
    out.add(part);
    if (out.size > 12) return { error: 'Use at most 12 topics per artifact.' };
  }
  return { value: [...out].sort() };
}

export function formatTopics(topics) {
  return Array.isArray(topics) && topics.length ? topics.join(', ') : '';
}
