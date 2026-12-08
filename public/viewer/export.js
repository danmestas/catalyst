/**
 * Viewer export controller: portable Save HTML rendered copy, Print, and ZIP download.
 */

import { COPY_MAX_BYTES, prepareRenderedCopy, printRenderedCopy } from '../rendered-copy.js';
import { zip } from '../zip.js';
import { $, el, notice, shortId } from './dom.js';

const enc = new TextEncoder();

export function createExportController({
  nonce, getArt, getInfo, getAccountInfo, getShown, getLink, getSessionEditToken,
  getReaderEpoch, getRenders, getFrameReady, getSessionSeq, sessionRequest,
  acceptSessionAccount, closePopovers,
}) {
  // A rendered copy carries page content, never viewer chrome, identity or an
  // access grant. The response belongs to one frame, version and confirmed account.
  const renderedCopies = new Map();
  let renderedCopyBusy = false;

  function cancelRenderedCopies() {
    for (const pending of renderedCopies.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error('The document or account changed. Try again.'));
    }
    renderedCopies.clear();
    for (const id of ['renderedCopyDialog', 'renderedCopyReady']) document.getElementById(id)?.close();
    document.getElementById('printFrame')?.remove();
  }

  function copyScope() {
    return { epoch: getReaderEpoch(), artifact: getArt()?.id, version: getShown()?.checkin, render: getRenders(), page: $('frame').contentWindow };
  }

  function copyCurrent(scope) {
    return scope.epoch === getReaderEpoch() && scope.artifact === getArt()?.id && scope.version === getShown()?.checkin
      && scope.render === getRenders() && scope.page === $('frame').contentWindow && getFrameReady();
  }

  function captureRenderedCopy(scope) {
    return new Promise((resolve, reject) => {
      const request = crypto.randomUUID();
      const timer = setTimeout(() => {
        renderedCopies.delete(request);
        reject(new Error('The page did not respond. Refresh it and try again.'));
      }, 15000);
      renderedCopies.set(request, { scope, resolve, reject, timer });
      scope.page.postMessage({ __artifactRenderedCopy: 1, render: scope.render, request }, '*');
    });
  }

  function confirmRenderedCopy(action) {
    if (document.getElementById('renderedCopyDialog') || document.getElementById('renderedCopyReady') || !getShown() || !getFrameReady()) return;
    const scope = copyScope();
    const dialog = el('dialog', { id: 'renderedCopyDialog', className: 'rendered-copy-dialog' });
    const heading = el('h2', { id: 'renderedCopyHeading', textContent: action === 'save' ? 'Save rendered HTML?' : 'Print this artifact?' });
    dialog.setAttribute('aria-labelledby', heading.id);
    const description = el('p', { textContent: 'A read-only copy of the rendered document will be prepared. It has no live artifact API or viewer access grant.' });
    const cancel = el('button', { id: 'renderedCopyCancel', type: 'button', textContent: 'Cancel' });
    const proceed = el('button', { id: 'renderedCopyConfirm', type: 'button', className: 'accent', textContent: action === 'save' ? 'Save HTML' : 'Print' });
    cancel.addEventListener('click', () => dialog.close());
    proceed.addEventListener('click', () => {
      dialog.close();
      if (copyCurrent(scope)) exportRenderedCopy(action);
      else notice('The document or account changed. Review it and try again.');
    });
    dialog.addEventListener('close', () => dialog.remove(), { once: true });
    dialog.append(heading, description, el('div', { className: 'rendered-copy-actions' }, cancel, proceed));
    document.body.append(dialog); dialog.showModal(); cancel.focus();
  }

  async function verifyCopyAccess(scope) {
    if (!getLink()?.token) {
      const { id, seq } = await sessionRequest({ fresh: true });
      if (seq !== getSessionSeq() || id === null) throw new Error('Could not confirm account access. No copy was exported.');
      acceptSessionAccount(id);
      if (!id || !copyCurrent(scope)) throw new Error('Your account changed. Review access and try again.');
    }
    await getArt().info();
    if (!copyCurrent(scope)) throw new Error('The document or account changed. Try again.');
  }

  function offerRenderedDownload(url, filename, scope, warnings) {
    const dialog = el('dialog', { id: 'renderedCopyReady', className: 'rendered-copy-dialog' });
    const title = el('h2', { id: 'renderedCopyReadyTitle', textContent: 'Your rendered copy is ready' });
    dialog.setAttribute('aria-labelledby', title.id);
    const description = el('p', { textContent: warnings.length ? warnings[0] : 'Save this portable, read-only HTML file. It contains no live artifact API or viewer access grant.' });
    const cancel = el('button', { type: 'button', textContent: 'Cancel' });
    const download = el('a', { id: 'renderedCopyDownload', className: 'button accent', href: url, download: filename, textContent: 'Save HTML' });
    let delivered = false;
    cancel.addEventListener('click', () => dialog.close());
    download.addEventListener('click', event => {
      if (!copyCurrent(scope)) {
        event.preventDefault(); dialog.close(); notice('The document or account changed. Prepare the copy again.'); return;
      }
      // Let the browser handle a real user click. A second synthetic automatic
      // download can otherwise be blocked even after the copy was prepared.
      delivered = true; notice('Rendered HTML download requested.');
      setTimeout(() => dialog.close(), 0);
    });
    const deadline = setTimeout(() => { if (dialog.open) dialog.close(); }, 120000);
    dialog.addEventListener('close', () => { clearTimeout(deadline); if (!delivered) URL.revokeObjectURL(url); dialog.remove(); }, { once: true });
    dialog.append(title, description, el('div', { className: 'rendered-copy-actions' }, cancel, download));
    document.body.append(dialog); dialog.showModal(); download.focus();
  }

  async function exportRenderedCopy(action) {
    const shown = getShown(), info = getInfo(), accountInfo = getAccountInfo(), link = getLink();
    if (renderedCopyBusy || document.getElementById('renderedCopyReady') || !shown || !getFrameReady()) return;
    const scope = copyScope();
    renderedCopyBusy = true; closePopovers();
    notice(action === 'print' ? 'Preparing the whole document for printing…' : 'Preparing a portable rendered copy…');
    try {
      await verifyCopyAccess(scope);
      const source = await captureRenderedCopy(scope);
      if (!copyCurrent(scope)) throw new Error('The document changed. Try again.');
      const copy = await prepareRenderedCopy(source, {
        origin: location.origin,
        blobs: shown.blobs,
        nonce,
        omit: [link?.token, info?.readToken, info?.commentToken, info?.cleanToken, accountInfo?.readToken, accountInfo?.commentToken, accountInfo?.cleanToken, getSessionEditToken()],
      });
      await verifyCopyAccess(scope);
      const url = URL.createObjectURL(new Blob([copy.html], { type: 'text/html;charset=utf-8' }));
      if (action === 'save') {
        setTimeout(() => URL.revokeObjectURL(url), 120000);
        const name = (copy.title || info.title || 'artifact').replace(/[^\w.-]+/g, '-').replace(/^-+|-+$/g, '') || 'artifact';
        offerRenderedDownload(url, `${name.slice(0, 100)}-${shortId(scope.version)}.html`, scope, copy.warnings);
        notice('Rendered copy ready. Choose Save HTML to save the file.');
      } else {
        notice(copy.warnings.length ? 'Print copy ready with a media warning. ZIP retains the original files.' : 'Print copy ready. The whole rendered document is included.');
        await printRenderedCopy(url, { isCurrent: () => copyCurrent(scope) });
      }
    } catch (error) {
      if (copyCurrent(scope)) notice(`Could not export: ${error.message}`);
    } finally { renderedCopyBusy = false; }
  }

  function handleMessage(event) {
    const d = event.data;
    if (d?.__artifactRenderedCopy === 1) {
      const pending = renderedCopies.get(d.request);
      if (!pending || event.source !== pending.scope.page || d.render !== pending.scope.render) return true;
      clearTimeout(pending.timer); renderedCopies.delete(d.request);
      if (!copyCurrent(pending.scope)) { pending.reject(new Error('The document or account changed. Try again.')); return true; }
      if (typeof d.error === 'string') { pending.reject(new Error('The page could not prepare a rendered copy.')); return true; }
      if (typeof d.html !== 'string' || enc.encode(d.html).byteLength > COPY_MAX_BYTES) { pending.reject(new Error('The rendered document is too large. Download its files instead.')); return true; }
      pending.resolve(d.html);
      return true;
    }
    if (d?.__artifactCopyShortcut === 1 && event.source === $('frame').contentWindow && d.render === getRenders()
      && ['save', 'print'].includes(d.action) && navigator.userActivation.isActive) {
      // Same-frame scripts can forge a message during an unrelated click. A
      // parent-owned confirmation, not activation alone, authorizes the action.
      confirmRenderedCopy(d.action);
      return true;
    }
    return false;
  }

  $('saveHtmlBtn').addEventListener('click', () => exportRenderedCopy('save'));
  $('printCopyBtn').addEventListener('click', () => exportRenderedCopy('print'));
  addEventListener('keydown', event => {
    if (!event.isTrusted || !(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey) return;
    const action = event.key.toLowerCase() === 's' ? 'save' : event.key.toLowerCase() === 'p' ? 'print' : '';
    if (!action || !getShown() || !getFrameReady()) return;
    event.preventDefault(); if (!event.repeat) exportRenderedCopy(action);
  }, true);

  // Every file of the version shown, with the real bytes of images and other blobs.
  for (const id of ['downloadBtn', 'downloadFilesBtn']) $(id).addEventListener('click', async () => {
    closePopovers();
    notice('Preparing the download…');
    try {
      const shown = getShown(), info = getInfo(), art = getArt();
      const files = {};
      for (const [path, bytes] of Object.entries(shown.files)) files[path] = shown.blobs?.[path] ? await art.blob(shown.blobs[path]) : bytes;
      const name = (info.title || 'artifact').replace(/[^\w.-]+/g, '-').replace(/^-+|-+$/g, '') || 'artifact';
      const a = el('a', { href: URL.createObjectURL(zip(files)), download: `${name}-${shortId(shown.checkin)}.zip` });
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 60_000);
      notice(`Downloaded ${a.download}.`);
    } catch (e) {
      notice(`Could not download: ${e.message}`);
    }
  });

  return { cancelRenderedCopies, confirmRenderedCopy, exportRenderedCopy, handleMessage };
}
