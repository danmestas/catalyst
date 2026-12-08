/**
 * Pure client-side unified line diff and check-in bundle comparison.
 * Zero external dependencies; safe for arbitrary untrusted text (returns plain data only).
 */

const TEXT_EXT = /\.(?:html?|css|m?js|cjs|ts|tsx|jsx|json|svg|xml|txt|md|markdown|csv|tsv|yaml|yml|toml|ini|conf|sh|py|go|rs|sql|pikchr)$/i;
const MAX_LCS_CELLS = 2_000_000;
const dec = new TextDecoder('utf-8', { fatal: true });

/** Format a byte count for display in binary/blob diff headers. */
export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function splitLines(text) {
  if (!text) return [];
  const norm = text.replace(/\r\n/g, '\n');
  const lines = norm.split('\n');
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

/** Decode bytes as UTF-8 text if `path` looks textual and decodes cleanly without NUL bytes. */
function decodeText(path, bytes) {
  if (!(bytes instanceof Uint8Array)) return null;
  if (bytes.includes(0)) return null;
  if (!TEXT_EXT.test(path) && bytes.byteLength > 256 * 1024) return null;
  try { return dec.decode(bytes); } catch { return null; }
}

/** Compare two Uint8Arrays for exact byte equality. */
function bytesEqual(a, b) {
  if (a === b) return true;
  if (!a || !b || a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) if (a[i] !== b[i]) return false;
  return true;
}

/**
 * Compute unified diff hunks between `beforeText` and `afterText`.
 * Returns `{ added, removed, hunks: [{ oldStart, oldCount, newStart, newCount, lines }] }`.
 */
export function diffLines(beforeText, afterText, { context = 3 } = {}) {
  const a = splitLines(beforeText);
  const b = splitLines(afterText);

  let prefix = 0;
  const minLen = Math.min(a.length, b.length);
  while (prefix < minLen && a[prefix] === b[prefix]) prefix++;

  let suffix = 0;
  while (suffix < minLen - prefix && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) suffix++;

  const midA = a.slice(prefix, a.length - suffix);
  const midB = b.slice(prefix, b.length - suffix);

  if (!midA.length && !midB.length) return { added: 0, removed: 0, hunks: [] };

  // Build edit script for the middle slice: { type: 'ctx' | 'del' | 'add', oldLine, newLine, text }
  const ops = [];
  for (let i = 0; i < prefix; i++) {
    ops.push({ type: 'ctx', oldLine: i + 1, newLine: i + 1, text: a[i] });
  }

  const m = midA.length, n = midB.length;
  if (m === 0) {
    for (let j = 0; j < n; j++) ops.push({ type: 'add', oldLine: null, newLine: prefix + j + 1, text: midB[j] });
  } else if (n === 0) {
    for (let i = 0; i < m; i++) ops.push({ type: 'del', oldLine: prefix + i + 1, newLine: null, text: midA[i] });
  } else if (m * n > MAX_LCS_CELLS) {
    // Bounded fallback for very large files so the UI stays responsive.
    for (let i = 0; i < m; i++) ops.push({ type: 'del', oldLine: prefix + i + 1, newLine: null, text: midA[i] });
    for (let j = 0; j < n; j++) ops.push({ type: 'add', oldLine: null, newLine: prefix + j + 1, text: midB[j] });
  } else {
    // Classic LCS DP table stored flat in a Uint32Array for speed and low memory.
    const cols = n + 1;
    const dp = new Uint32Array((m + 1) * cols);
    for (let i = m - 1; i >= 0; i--) {
      const row = i * cols;
      const next = (i + 1) * cols;
      for (let j = n - 1; j >= 0; j--) {
        dp[row + j] = midA[i] === midB[j]
          ? dp[next + j + 1] + 1
          : Math.max(dp[next + j], dp[row + j + 1]);
      }
    }
    let i = 0, j = 0;
    while (i < m && j < n) {
      if (midA[i] === midB[j]) {
        ops.push({ type: 'ctx', oldLine: prefix + i + 1, newLine: prefix + j + 1, text: midA[i] });
        i++; j++;
      } else if (dp[(i + 1) * cols + j] >= dp[i * cols + j + 1]) {
        ops.push({ type: 'del', oldLine: prefix + i + 1, newLine: null, text: midA[i] });
        i++;
      } else {
        ops.push({ type: 'add', oldLine: null, newLine: prefix + j + 1, text: midB[j] });
        j++;
      }
    }
    while (i < m) { ops.push({ type: 'del', oldLine: prefix + i + 1, newLine: null, text: midA[i] }); i++; }
    while (j < n) { ops.push({ type: 'add', oldLine: null, newLine: prefix + j + 1, text: midB[j] }); j++; }
  }

  for (let k = 0; k < suffix; k++) {
    ops.push({
      type: 'ctx',
      oldLine: a.length - suffix + k + 1,
      newLine: b.length - suffix + k + 1,
      text: a[a.length - suffix + k],
    });
  }

  let added = 0, removed = 0;
  const changeIndices = [];
  for (let idx = 0; idx < ops.length; idx++) {
    if (ops[idx].type === 'add') { added++; changeIndices.push(idx); }
    else if (ops[idx].type === 'del') { removed++; changeIndices.push(idx); }
  }
  if (!changeIndices.length) return { added: 0, removed: 0, hunks: [] };

  // Group nearby changes into unified diff hunks with `context` lines on each side.
  const hunks = [];
  let start = Math.max(0, changeIndices[0] - context);
  let end = Math.min(ops.length - 1, changeIndices[0] + context);
  for (let c = 1; c < changeIndices.length; c++) {
    const nextStart = Math.max(0, changeIndices[c] - context);
    const nextEnd = Math.min(ops.length - 1, changeIndices[c] + context);
    if (nextStart <= end + 1) {
      end = nextEnd;
    } else {
      hunks.push(buildHunk(ops.slice(start, end + 1)));
      start = nextStart;
      end = nextEnd;
    }
  }
  hunks.push(buildHunk(ops.slice(start, end + 1)));
  return { added, removed, hunks };
}

function buildHunk(lines) {
  let oldStart = 0, oldCount = 0, newStart = 0, newCount = 0;
  for (const line of lines) {
    if (line.oldLine !== null) {
      if (!oldStart) oldStart = line.oldLine;
      oldCount++;
    }
    if (line.newLine !== null) {
      if (!newStart) newStart = line.newLine;
      newCount++;
    }
  }
  return { oldStart, oldCount, newStart, newCount, lines };
}

/**
 * Compare two check-in bundles (`{ files, blobs }`).
 * Text blobs whose real bytes were fetched into `bundle.files` are diffed as text;
 * binary blobs (remaining pointer-backed entries in `bundle.blobs` or non-UTF-8 bytes)
 * are summarized by size and sha256 without downloading binary payload bytes.
 */
export function diffBundles(baseBundle, targetBundle) {
  const baseFiles = baseBundle?.files ?? {};
  const targetFiles = targetBundle?.files ?? {};
  const baseBlobs = baseBundle?.blobs ?? {};
  const targetBlobs = targetBundle?.blobs ?? {};
  const paths = [...new Set([...Object.keys(baseFiles), ...Object.keys(targetFiles)])].sort();

  const files = [];
  let addedFiles = 0, modifiedFiles = 0, removedFiles = 0, totalAddedLines = 0, totalRemovedLines = 0;

  for (const path of paths) {
    const hasOld = Object.hasOwn(baseFiles, path);
    const hasNew = Object.hasOwn(targetFiles, path);
    const oldBlob = baseBlobs[path] ?? null;
    const newBlob = targetBlobs[path] ?? null;
    const oldBytes = hasOld ? baseFiles[path] : null;
    const newBytes = hasNew ? targetFiles[path] : null;

    const oldIsBinaryBlob = !!oldBlob && !TEXT_EXT.test(path);
    const newIsBinaryBlob = !!newBlob && !TEXT_EXT.test(path);

    const oldSize = oldIsBinaryBlob ? (oldBlob.size ?? oldBytes?.byteLength ?? 0) : (oldBytes?.byteLength ?? 0);
    const newSize = newIsBinaryBlob ? (newBlob.size ?? newBytes?.byteLength ?? 0) : (newBytes?.byteLength ?? 0);

    // Unchanged check: compare sha256 for binary blobs, or exact bytes for inline/text files.
    if (hasOld && hasNew) {
      if (oldIsBinaryBlob && newIsBinaryBlob && oldBlob.sha256 && newBlob.sha256) {
        if (oldBlob.sha256 === newBlob.sha256) continue;
      } else if (!oldIsBinaryBlob && !newIsBinaryBlob && bytesEqual(oldBytes, newBytes)) {
        continue;
      }
    }

    const status = !hasOld ? 'added' : !hasNew ? 'removed' : 'modified';
    if (status === 'added') addedFiles++;
    else if (status === 'removed') removedFiles++;
    else modifiedFiles++;

    const oldText = !hasOld ? '' : oldIsBinaryBlob ? null : decodeText(path, oldBytes);
    const newText = !hasNew ? '' : newIsBinaryBlob ? null : decodeText(path, newBytes);

    if (oldText === null || newText === null) {
      files.push({ path, status, binary: true, oldSize, newSize, added: 0, removed: 0, hunks: [] });
      continue;
    }

    const diff = diffLines(oldText, newText);
    totalAddedLines += diff.added;
    totalRemovedLines += diff.removed;
    files.push({ path, status, binary: false, oldSize, newSize, ...diff });
  }

  return { addedFiles, modifiedFiles, removedFiles, totalAddedLines, totalRemovedLines, files };
}
