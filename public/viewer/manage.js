/**
 * Artifact management actions in the viewer: rename, expiration, archive,
 * restore, delete, and file/folder upload.
 */

import { ConflictError, fragment, readFileList } from '../client.js';
import { formatTopics, parseTopicInput } from '../organization.js';
import { $, confirmDialog, dialogClose, localDateTimeValue, notice, shortId } from './dom.js';

export function createManageController({
  getArt, getInfo, getShown, getLink, getEpoch, getAccountId, stillCurrent,
  shareAuthority, managementAuthorization, closePopovers, renderChrome, renderShare,
  loadLibrary, loadCollection, reload,
}) {
  /** A same-origin cookie call. Never a capability Authorization header. */
  async function manageRequest(path, { method = 'GET', body, allowWrite = false } = {}) {
    // Reads may use the page's last confirmed identity; a write revalidates it
    // first so a restored page cannot change an artifact after sign-out.
    if (method !== 'GET' && !(await managementAuthorization({ allowWrite }))) {
      throw new Error('Sign in to manage this artifact.');
    }
    const headers = body === undefined ? {} : { 'Content-Type': 'application/json' };
    const response = await fetch(path, {
      method, headers, credentials: 'same-origin', cache: 'no-store',
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const detail = response.status === 204 ? null : await response.json().catch(() => null);
    if (!response.ok) throw new Error(typeof detail?.error === 'string' ? detail.error : `Request failed (HTTP ${response.status}).`);
    return detail;
  }

  const managePath = suffix => `/api/artifacts/${encodeURIComponent(getArt().id)}/${suffix}`;

  for (const dialog of [$('renameDialog'), $('organizeDialog'), $('expirationDialog'), $('confirmDialog')]) {
    if (!dialog) continue;
    dialog.addEventListener('click', e => { if (e.target === dialog) dialogClose(dialog); });
    for (const button of dialog.querySelectorAll('[data-close]')) button.addEventListener('click', () => dialogClose(dialog));
  }

  $('renameBtn').addEventListener('click', () => {
    closePopovers();
    $('renameTitle').value = getInfo().title || '';
    $('renameStatus').textContent = '';
    $('renameDialog').showModal();
    $('renameTitle').focus();
    $('renameTitle').select();
  });

  $('renameForm').addEventListener('submit', async e => {
    e.preventDefault();
    if (!shareAuthority().canManage) return;
    const title = $('renameTitle').value.trim();
    if (!title) { $('renameStatus').textContent = 'A title is required.'; return; }
    const submit = $('renameForm').querySelector('[type=submit]');
    submit.disabled = $('renameTitle').readOnly = true;
    $('renameStatus').textContent = 'Saving…';
    const epoch = getEpoch(), owner = getAccountId();
    try {
      await manageRequest(managePath('manage'), { method: 'PATCH', body: { title } });
      if (!stillCurrent(epoch, owner)) return; // another account owns this page now
      getInfo().title = title;
      $('renameStatus').textContent = 'Saved.';
      renderChrome();
      dialogClose($('renameDialog'));
      notice('Title saved.');
    } catch (err) {
      if (!stillCurrent(epoch, owner)) return;
      $('renameStatus').textContent = `Could not rename: ${err.message}`;
    } finally {
      submit.disabled = $('renameTitle').readOnly = false;
    }
  });

  $('organizeBtn')?.addEventListener('click', () => {
    closePopovers();
    const info = getInfo();
    $('organizeCollection').value = info.collection || '';
    $('organizeTopics').value = formatTopics(info.topics);
    $('organizeProject').value = info.project || '';
    $('organizeStatus').textContent = '';
    $('organizeDialog').showModal();
    $('organizeCollection').focus();
  });

  $('organizeForm')?.addEventListener('submit', async e => {
    e.preventDefault();
    if (!shareAuthority().canManage) return;
    const parsedTopics = parseTopicInput($('organizeTopics').value);
    if ('error' in parsedTopics) { $('organizeStatus').textContent = parsedTopics.error; return; }
    const collection = $('organizeCollection').value.trim() || null;
    const project = $('organizeProject').value.trim() || null;
    const submit = $('organizeForm').querySelector('[type=submit]');
    submit.disabled = true;
    $('organizeStatus').textContent = 'Saving…';
    const epoch = getEpoch(), owner = getAccountId();
    try {
      await manageRequest(managePath('manage'), {
        method: 'PATCH',
        body: { collection, topics: parsedTopics.value, project },
      });
      if (!stillCurrent(epoch, owner)) return;
      getInfo().collection = collection;
      getInfo().topics = parsedTopics.value;
      getInfo().project = project;
      $('organizeStatus').textContent = 'Saved.';
      loadCollection?.(true);
      dialogClose($('organizeDialog'));
      notice('Organization saved.');
    } catch (err) {
      if (!stillCurrent(epoch, owner)) return;
      $('organizeStatus').textContent = `Could not save: ${err.message}`;
    } finally {
      submit.disabled = false;
    }
  });

  $('expirationBtn').addEventListener('click', () => {
    closePopovers();
    const info = getInfo();
    $('expiryMode').value = info.expiresAt ? 'date' : 'never';
    $('expiryDate').value = info.expiresAt ? localDateTimeValue(info.expiresAt) : '';
    $('expiryDate').disabled = $('expiryMode').value === 'never';
    $('expiryDateLabel').hidden = $('expiryMode').value === 'never';
    $('expirationStatus').textContent = info.expiresAt
      ? `Currently expires ${new Date(info.expiresAt).toLocaleString()}.`
      : 'This artifact does not expire.';
    $('expirationDialog').showModal();
    if ($('expiryMode').value === 'date') $('expiryDate').focus(); else $('expiryMode').focus();
  });

  $('expiryMode').addEventListener('change', () => {
    const never = $('expiryMode').value === 'never';
    $('expiryDate').disabled = never;
    $('expiryDateLabel').hidden = never;
    if (!never) $('expiryDate').focus();
  });

  $('expirationForm').addEventListener('submit', async e => {
    e.preventDefault();
    if (!shareAuthority().canManage) return;
    let expiresAt;
    if ($('expiryMode').value === 'never') expiresAt = null;
    else {
      const chosen = new Date($('expiryDate').value);
      if (!chosen.getTime()) { $('expirationStatus').textContent = 'Choose a date and time, or choose Never expires.'; return; }
      if (chosen.getTime() <= Date.now()) { $('expirationStatus').textContent = 'Choose a time in the future.'; return; }
      expiresAt = chosen.toISOString();
    }
    const submit = $('expirationForm').querySelector('[type=submit]');
    submit.disabled = true;
    $('expirationStatus').textContent = 'Saving…';
    const epoch = getEpoch(), owner = getAccountId();
    try {
      const result = await manageRequest(managePath('manage'), { method: 'PATCH', body: { expiresAt } });
      if (!stillCurrent(epoch, owner)) return;
      getInfo().expiresAt = expiresAt;
      renderShare();
      dialogClose($('expirationDialog'));
      notice(result?.expirationPending ? 'Expiration update accepted. The library is still updating.' : expiresAt ? 'Expiration saved.' : 'Expiration cleared.');
    } catch (err) {
      if (!stillCurrent(epoch, owner)) return;
      $('expirationStatus').textContent = `Could not save: ${err.message}`;
    } finally {
      submit.disabled = false;
    }
  });

  $('archiveBtn').addEventListener('click', async () => {
    closePopovers();
    if (!shareAuthority().canManage) return;
    const info = getInfo();
    // The artifact info carries no archive flag, so archive is a one-way action
    // here; Archived in the library is where it is restored.
    const ok = await confirmDialog({
      title: 'Archive artifact',
      body: `Archive “${info.title}”? It leaves the library, but its links keep working. You can restore it from Archived in the library.`,
      confirmLabel: 'Archive',
    });
    if (!ok) return;
    const button = $('archiveBtn');
    button.disabled = true;
    button.setAttribute('aria-busy', 'true');
    try {
      await manageRequest(managePath('manage'), { method: 'PATCH', body: { archived: true } });
      button.textContent = 'Archived';
      button.title = 'Archived — restore from Archived in the library';
      notice('Archived. It leaves the library and its links keep working.');
      loadLibrary(true);
    } catch (err) {
      button.disabled = false;
      notice(`Could not archive: ${err.message}`);
    } finally {
      button.removeAttribute('aria-busy');
    }
  });

  $('restoreBtn').addEventListener('click', async () => {
    const shown = getShown(), info = getInfo(), link = getLink(), art = getArt();
    const ok = await confirmDialog({
      title: `Restore version ${shortId(shown.checkin)}`,
      body: `Publish a new latest version using the files from ${shortId(shown.checkin)}? Previous versions stay in history. Files added in newer versions are kept alongside the restored files.`,
      confirmLabel: 'Restore this version',
    });
    if (!ok) return;
    const btn = $('restoreBtn');
    btn.disabled = true;
    btn.setAttribute('aria-busy', 'true');
    try {
      // Re-commits this version's files on top of the tip; files added since stay.
      await art.publish(info.tip, shown.files, `Restore ${shortId(shown.checkin)}`);
      location.hash = fragment({ token: link.token });
    } catch (e) {
      btn.disabled = false;
      $('oldText').textContent = e instanceof ConflictError
        ? 'Someone published while you were looking. Open the latest version and try again.'
        : `Could not restore: ${e.message}`;
    } finally {
      btn.removeAttribute('aria-busy');
    }
  });

  $('deleteBtn').addEventListener('click', async () => {
    closePopovers();
    const info = getInfo(), art = getArt();
    const ok = await confirmDialog({
      title: 'Delete artifact',
      body: `Move “${info.title}” to the recycle bin? Its links stop working now. The owner can restore it, with its history, from the library’s recycle bin for 30 days; after that it is deleted for good. Published public snapshots remain available until explicitly unpublished.`,
      confirmLabel: 'Move to recycle bin',
      danger: true,
      typed: 'DELETE',
    });
    if (!ok) return;
    const button = $('deleteBtn');
    button.disabled = true;
    button.setAttribute('aria-busy', 'true');
    try {
      await art.remove();
      location.replace('/');
    } catch (e) {
      button.disabled = false;
      notice(`Could not delete: ${e.message}`);
    } finally {
      button.removeAttribute('aria-busy');
    }
  });

  // Editors add or replace files: a new version on top of the latest, keeping
  // the files they didn't choose. A folder's files keep their paths inside it.
  for (const [btn, input] of [['uploadFilesBtn', 'uploadFiles'], ['uploadFolderBtn', 'uploadFolder']]) {
    $(btn).addEventListener('click', () => { closePopovers(); $(input).value = ''; $(input).click(); });
    $(input).addEventListener('change', async () => {
      const chosen = await readFileList($(input).files);
      const paths = Object.keys(chosen);
      if (!paths.length) return;
      const what = paths.length === 1 ? paths[0] : `${paths.length} files`;
      notice(`Uploading ${what}…`);
      try {
        const info = getInfo(), link = getLink(), art = getArt();
        await art.publish(info.tip, chosen, `Upload ${what}`);
        if (link.at) location.hash = fragment({ token: link.token });
        else await reload(true);
        notice(`Uploaded ${what}.`);
      } catch (e) {
        notice(e instanceof ConflictError
          ? 'Someone published while you were looking. Open the latest version and upload again.'
          : `Could not upload: ${e.message}`);
      }
    });
  }

  return { manageRequest, managePath };
}
