/**
 * History inspector and version diff dialog controller.
 * Fetches check-in bundles on demand through the artifact client and computes
 * unified text diffs + binary blob size changes locally.
 */

import { fragment } from '../client.js';
import { diffBundles, formatBytes } from '../diff.js';
import { $, ago, dialogClose, el, shortId } from './dom.js';

export function createHistoryController({
  getArt, getInfo, getShown, getLink, getInspectorMode, fetchTextBlobs,
}) {
  // In-memory bundle cache scoped to one artifact id, cleared when switching artifacts.
  let cacheArtifactId = '';
  const bundleCache = new Map();
  let diffSeq = 0;

  function ensureCacheScope() {
    const id = getArt()?.id ?? '';
    if (id !== cacheArtifactId) {
      cacheArtifactId = id;
      bundleCache.clear();
    }
  }

  async function loadBundle(checkin) {
    ensureCacheScope();
    const shown = getShown();
    if (shown?.checkin === checkin) return shown;
    if (bundleCache.has(checkin)) return bundleCache.get(checkin);
    const bundle = await getArt().bundle(checkin);
    await fetchTextBlobs(bundle);
    bundleCache.set(checkin, bundle);
    return bundle;
  }

  function versionOptionLabel(c, idx) {
    const comment = (c.comment || '(no comment)').slice(0, 48);
    return `${shortId(c.uuid)}${idx === 0 ? ' (Latest)' : ''} · ${comment}`;
  }

  function populateSelectors(baseUuid, targetUuid) {
    const timeline = getInfo()?.timeline ?? [];
    for (const [baseId, targetId] of [['diffBase', 'diffTarget'], ['diffDialogBase', 'diffDialogTarget']]) {
      const baseSel = $(baseId), targetSel = $(targetId);
      if (!baseSel || !targetSel) continue;
      baseSel.replaceChildren(...timeline.map((c, idx) => el('option', { value: c.uuid, textContent: versionOptionLabel(c, idx) })));
      targetSel.replaceChildren(...timeline.map((c, idx) => el('option', { value: c.uuid, textContent: versionOptionLabel(c, idx) })));
      baseSel.value = baseUuid;
      targetSel.value = targetUuid;
    }
  }

  function renderDiffResult(baseUuid, targetUuid, result) {
    const body = $('diffBody');
    const summary = $('diffSummary');
    if (!result.files.length) {
      summary.textContent = `No file changes between ${shortId(baseUuid)} and ${shortId(targetUuid)}.`;
      body.replaceChildren(el('p', { className: 'hint', textContent: 'Both versions contain identical files.' }));
      return;
    }
    const parts = [`${result.files.length} file${result.files.length === 1 ? '' : 's'} changed`];
    if (result.totalAddedLines) parts.push(`+${result.totalAddedLines}`);
    if (result.totalRemovedLines) parts.push(`-${result.totalRemovedLines}`);
    summary.textContent = parts.join(' · ');

    body.replaceChildren(...result.files.map(file => {
      const badgeLabel = file.status === 'added' ? 'Added' : file.status === 'removed' ? 'Removed' : 'Modified';
      const statsText = file.binary
        ? (file.status === 'added' ? `Binary · ${formatBytes(file.newSize)}`
          : file.status === 'removed' ? `Binary · ${formatBytes(file.oldSize)} removed`
          : `Binary · ${formatBytes(file.oldSize)} → ${formatBytes(file.newSize)}`)
        : `+${file.added} -${file.removed}`;
      const details = el('details', { className: 'diff-file', open: true },
        el('summary', { className: 'diff-file-head' },
          el('span', { className: `diff-badge diff-badge-${file.status}`, textContent: badgeLabel }),
          el('code', { className: 'diff-file-path', textContent: file.path }),
          el('span', { className: 'diff-file-stats muted', textContent: statsText })));

      if (file.binary) {
        details.append(el('p', { className: 'diff-binary-note muted', textContent: `Binary file (${statsText}).` }));
        return details;
      }

      const table = el('div', { className: 'diff-code', role: 'region', 'aria-label': `Diff for ${file.path}` });
      for (const hunk of file.hunks) {
        table.append(el('div', {
          className: 'diff-line diff-hunk',
          textContent: `@@ -${hunk.oldStart},${hunk.oldCount} +${hunk.newStart},${hunk.newCount} @@`,
        }));
        for (const line of hunk.lines) {
          const prefix = line.type === 'add' ? '+' : line.type === 'del' ? '-' : ' ';
          table.append(el('div', { className: `diff-line diff-${line.type}` },
            el('span', { className: 'diff-num', 'aria-hidden': 'true', textContent: line.oldLine == null ? '' : String(line.oldLine) }),
            el('span', { className: 'diff-num', 'aria-hidden': 'true', textContent: line.newLine == null ? '' : String(line.newLine) }),
            el('span', { className: 'diff-sign', 'aria-hidden': 'true', textContent: prefix }),
            el('span', { className: 'diff-text', textContent: line.text })));
        }
      }
      details.append(table);
      return details;
    }));
  }

  async function openDiff(baseUuid, targetUuid) {
    const dialog = $('diffDialog');
    if (!dialog || !baseUuid || !targetUuid) return;
    populateSelectors(baseUuid, targetUuid);
    $('diffHeading').textContent = `Compare ${shortId(baseUuid)} → ${shortId(targetUuid)}`;
    $('diffSummary').textContent = 'Loading versions…';
    $('diffBody').replaceChildren();
    if (!dialog.open) dialog.showModal();
    const seq = ++diffSeq;
    try {
      const [baseBundle, targetBundle] = await Promise.all([loadBundle(baseUuid), loadBundle(targetUuid)]);
      if (seq !== diffSeq || !dialog.open) return;
      renderDiffResult(baseUuid, targetUuid, diffBundles(baseBundle, targetBundle));
    } catch (err) {
      if (seq !== diffSeq || !dialog.open) return;
      $('diffSummary').textContent = '';
      $('diffBody').replaceChildren(el('p', { className: 'hint danger', textContent: `Could not load diff: ${err.message}` }));
    }
  }

  function renderVersions() {
    const info = getInfo(), shown = getShown(), link = getLink();
    const timeline = info.timeline;
    const count = timeline.length;
    $('versionCount').textContent = `${count} check-in${count === 1 ? '' : 's'}`;

    const controls = $('diffControls');
    if (controls) {
      controls.hidden = count < 2;
      if (count >= 2) {
        const activeIdx = Math.max(0, timeline.findIndex(c => c.uuid === shown.checkin));
        const targetUuid = timeline[activeIdx]?.uuid ?? timeline[0].uuid;
        const baseUuid = timeline[Math.min(activeIdx + 1, count - 1)]?.uuid ?? timeline[count - 1].uuid;
        populateSelectors(baseUuid === targetUuid ? timeline[Math.max(0, activeIdx - 1)].uuid : baseUuid, targetUuid);
      }
    }

    $('versionList').replaceChildren(...timeline.map((c, idx) => {
      const item = el('a', {
        className: 'version',
        href: fragment({ token: link.token, at: c.uuid === info.tip ? '' : c.uuid.slice(0, 16) }),
      },
        el('span', { className: 'mono', textContent: shortId(c.uuid) }),
        el('span', { className: 'what' },
          el('span', { textContent: c.comment || '(no comment)' }),
          el('span', { className: 'who', textContent: `${c.user} · ${ago(c.time)}` })),
        c.uuid === info.tip ? el('span', { className: 'tag latest', textContent: 'Latest' }) : el('span'));
      item.setAttribute('role', 'menuitemradio');
      item.setAttribute('aria-checked', String(c.uuid === shown.checkin));
      item.setAttribute('aria-current', String(c.uuid === shown.checkin));

      if (idx >= count - 1) return item;
      const parentUuid = timeline[idx + 1].uuid;
      const diffBtn = el('button', {
        type: 'button',
        className: 'version-diff-btn',
        textContent: 'Diff',
        title: `Compare ${shortId(parentUuid)} → ${shortId(c.uuid)}`,
        'aria-label': `Compare version ${shortId(c.uuid)} with previous version ${shortId(parentUuid)}`,
      });
      diffBtn.addEventListener('click', () => openDiff(parentUuid, c.uuid));
      return el('div', { className: 'version-row' }, item, diffBtn);
    }));

    // The version the reader is on, so a long history opens where they are.
    const active = $('versionList').querySelector('[aria-current="true"]');
    if (active && getInspectorMode() === 'history') {
      $('historyPanel').querySelector('.panel-scroll').scrollTop = Math.max(0, active.offsetTop - 48);
    }
  }

  const dialog = $('diffDialog');
  if (dialog) {
    dialog.addEventListener('click', e => { if (e.target === dialog) dialogClose(dialog); });
    for (const btn of dialog.querySelectorAll('[data-close]')) btn.addEventListener('click', () => dialogClose(dialog));
  }
  $('compareVersionsBtn')?.addEventListener('click', () => {
    openDiff($('diffBase').value, $('diffTarget').value);
  });
  for (const id of ['diffDialogBase', 'diffDialogTarget']) {
    $(id)?.addEventListener('change', () => {
      openDiff($('diffDialogBase').value, $('diffDialogTarget').value);
    });
  }

  function reset() {
    cacheArtifactId = '';
    bundleCache.clear();
    if (dialog?.open) dialogClose(dialog);
  }

  return { renderVersions, openDiff, reset };
}
