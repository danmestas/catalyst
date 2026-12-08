/** Content search-index backfill panel controller for the instance owner inventory view. */

import { $ } from './dom.js';

export function createSearchIndexBackfill({ api, isOwnerAdminView, getEpoch }) {
  let timer;
  let requestSeq = 0;

  const panelOpen = () => isOwnerAdminView() && $('search-index-panel').open;

  function stop() {
    clearTimeout(timer);
    timer = undefined;
    ++requestSeq;
  }

  function hide() {
    stop();
    $('search-index-panel').hidden = true;
    $('search-index-panel').open = false;
  }

  function setStatus(text) {
    $('search-index-status').textContent = text;
  }

  function formatProgress(status) {
    const processed = Number(status?.processed) || 0;
    const remaining = Number(status?.remaining) || 0;
    const failed = Number(status?.failed) || 0;
    const total = processed + remaining + failed;
    if (status?.status === 'running') return `Building: ${processed} of ${total} done${failed ? `, ${failed} failed` : ''}. You can leave this page; the work continues.`;
    if (status?.status === 'complete') return `Complete: ${processed} artifact${processed === 1 ? '' : 's'} indexed.`;
    if (status?.status === 'error') return `${failed} artifact${failed === 1 ? '' : 's'} could not be indexed. Start again to retry ${failed === 1 ? 'it' : 'them'}.`;
    return 'Not started. Artifacts published before content search existed are not searched until the index is built.';
  }

  // Read the progress the owner may see. A failed read leaves the last line in
  // place rather than claiming a state the server did not confirm.
  async function readStatus() {
    if (!panelOpen()) return null;
    const request = ++requestSeq;
    const epoch = getEpoch();
    const current = () => epoch === getEpoch() && request === requestSeq && panelOpen();
    let status;
    try { status = await api('/api/admin/search-index'); }
    catch (err) { if (!current()) return null; throw err; }
    if (!current()) return null;
    setStatus(formatProgress(status));
    $('search-index-start').textContent = status?.status === 'running' ? 'Build in progress' : status?.status === 'complete' ? 'Build again' : status?.status === 'error' ? 'Start again' : 'Build content search index';
    $('search-index-start').disabled = status?.status === 'running';
    return status;
  }

  // Poll only while the panel is open and a build is running. Each poll waits
  // for its own answer before scheduling the next, so a slow server never stacks
  // requests; the interval is deliberately unhurried.
  function schedulePoll() {
    clearTimeout(timer);
    timer = setTimeout(async () => {
      if (!panelOpen()) return;
      try {
        const status = await readStatus();
        if (!status) return;
        if (status.status === 'running') schedulePoll(); else stop();
      } catch { stop(); }
    }, 4000);
  }

  async function show() {
    if (!isOwnerAdminView()) return;
    stop();
    try {
      const status = await readStatus();
      if (status?.status === 'running') schedulePoll();
    } catch (err) { setStatus(`Could not read the index status. ${err.message}`); }
  }

  $('search-index-panel')?.addEventListener('toggle', () => {
    if (panelOpen()) show();
    else stop();
  });

  $('search-index-start')?.addEventListener('click', async () => {
    if (!panelOpen()) return;
    stop();
    const epoch = getEpoch();
    const request = ++requestSeq;
    const current = () => epoch === getEpoch() && request === requestSeq && panelOpen();
    $('search-index-start').disabled = true;
    try {
      const status = await api('/api/admin/search-index', { method: 'POST', body: {} });
      if (!current()) return;
      setStatus(formatProgress(status));
      $('search-index-start').textContent = 'Build in progress';
      schedulePoll();
    } catch (err) {
      if (!current()) return;
      setStatus(`Could not start the build. ${err.message}`);
      $('search-index-start').disabled = false;
    }
  });

  return { hide, stop, show };
}
