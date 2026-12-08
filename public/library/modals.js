/** Modal dialogs for artifact management, sharing, publishing, invitations, and API credentials. */

import { encodeFiles, readFileList, withBlobs } from '../client.js';
import { isBlob } from '../blobs.js';
import { formatTopics, parseTopicInput } from '../organization.js';
import { $, button, dateText, dateTimeText, localDateTimeValue, message, node, timeZoneName } from './dom.js';
import { agentReadGuide, cliSetupGuide } from './admin.js';

// A page's files: index.html, or a lone top-level HTML file renamed to it.
function withEntry(files) {
  if ('index.html' in files) return files;
  const pages = Object.keys(files).filter(p => /\.html?$/i.test(p) && !p.includes('/'));
  if (pages.length !== 1) throw new Error(pages.length ? 'Several HTML files were chosen: name the page index.html.' : 'Choose an HTML page (.html), with any files it uses.');
  const { [pages[0]]: page, ...rest } = files;
  return { 'index.html': page, ...rest };
}

export function createLibraryModals({
  api, getUser, getEpoch, getCollections, getTopics, mine, viewerUrl, loadPage, loadRecent, loadPeople,
  setOptions, clearStaleList, notify, onPublished, onOrganized,
}) {
  let dialogSequence = 0;
  let dialogFocus = null;

  function openDialog(title, ...children) {
    const alreadyOpen = $('dialog').open;
    if (!alreadyOpen) dialogFocus = document.activeElement;
    ++dialogSequence;
    $('dialog-title').textContent = title;
    $('dialog-body').replaceChildren(...children);
    message('dialog-error');
    if (!alreadyOpen) $('dialog').showModal();
    else $('dialog-close').focus();
    return dialogSequence;
  }

  function finishDialogClose() {
    // Native close events are queued. Never clear a reopened dialog or clean twice.
    if ($('dialog').open || dialogFocus === null) return;
    ++dialogSequence;
    $('dialog-body').replaceChildren(); // Includes any one-time credential.
    message('dialog-error');
    const focus = dialogFocus;
    dialogFocus = null;
    if (focus.isConnected) focus.focus();
    else $('main').focus();
  }

  function closeDialog() {
    $('dialog').close();
    finishDialogClose(); // Explicit closes remove secrets synchronously.
  }

  $('dialog-close').addEventListener('click', closeDialog);
  $('dialog').addEventListener('close', finishDialogClose);

  async function dialogTask(action, { close = true, reload = true } = {}) {
    const seq = dialogSequence, epoch = getEpoch();
    const controls = [...$('dialog-body').querySelectorAll('button,input,select')];
    const states = controls.map(c => c.disabled);
    controls.forEach(c => { c.disabled = true; });
    $('dialog-close').disabled = true;
    message('dialog-error');
    try {
      await action();
      if (epoch !== getEpoch()) return;
      if (seq === dialogSequence && close) closeDialog();
      if (reload && getUser()) { await loadPage(); loadRecent(true); }
    } catch (err) { if (seq === dialogSequence && $('dialog').open) message('dialog-error', err.message); }
    finally {
      $('dialog-close').disabled = false;
      controls.forEach((c, i) => { c.disabled = states[i]; });
    }
  }

  function formField(form, label, control) {
    form.append(node('label', { htmlFor: control.id, textContent: label }), control);
    return control;
  }

  function submit(form, text, action, danger = false, taskOptions = {}) {
    const b = node('button', { type: 'submit', className: `${danger ? 'danger' : 'primary'} full`, textContent: text });
    form.append(b);
    form.addEventListener('submit', e => { e.preventDefault(); dialogTask(action, taskOptions); });
    return b;
  }

  function confirmAction(title, text, actionName, action, danger = false, taskOptions = {}) {
    const form = node('form');
    form.append(node('p', { textContent: text }));
    const cancel = button('Cancel', () => closeDialog());
    const actions = node('div', { className: 'actions' }, cancel);
    const confirm = node('button', { type: 'submit', className: danger ? 'danger' : 'primary', textContent: actionName });
    actions.append(confirm); form.append(actions);
    form.addEventListener('submit', e => { e.preventDefault(); dialogTask(action, taskOptions); });
    openDialog(title, form);
    cancel.focus();
  }

  function openBinned(item) {
    const details = node('dl', { className: 'details-grid' });
    for (const [label, value] of [
      ['Owner', mine(item) ? 'You' : item.ownerName || 'Instance owner'],
      ['Moved to the bin', `${dateTimeText(item.binnedAt)}${item.binReason === 'expired' ? ', when its deadline passed' : ', when it was deleted'}`],
      ['Deleted for good', dateTimeText(item.purgeAt)],
    ]) details.append(node('dt', { textContent: label }), node('dd', { textContent: value }));
    const actions = node('div', { className: 'manage-actions' },
      button('Restore artifact', () => dialogTask(async () => {
        await api(`/api/bin/${encodeURIComponent(item.id)}/restore`, { method: 'POST' });
        notify('Artifact restored. Its earlier links work again.');
      }), 'primary'),
      button('Delete forever…', () => confirmAction('Delete forever?',
        `“${item.title}”, its history and its comments will be deleted now instead of on ${dateText(item.purgeAt)}. This cannot be undone.`,
        'Delete forever', async () => {
          await api(`/api/bin/${encodeURIComponent(item.id)}`, { method: 'DELETE' });
          notify('Artifact deleted forever.');
        }, true), 'danger'));
    openDialog(item.title || 'Untitled artifact', details, actions,
      node('p', { className: 'explain', textContent: 'While an artifact is in the recycle bin, none of its links open. Restoring it brings back the same links, history, comments and sharing.' }));
  }

  function collectionDatalist(id) {
    const list = node('datalist', { id });
    for (const c of getCollections?.() || []) list.append(node('option', { value: c.name }));
    return list;
  }

  function topicSuggestions(targetInput) {
    const existing = getTopics?.() || [];
    if (!existing.length) return null;
    const row = node('div', { className: 'org-chips' });
    for (const t of existing.slice(0, 12)) {
      const chip = button(`#${t.name}`, () => {
        const rawTokens = targetInput.value.split(/[\s,]+/).map(s => s.trim()).filter(Boolean);
        const normalized = rawTokens.map(s => s.replace(/^#/, '').toLowerCase());
        const idx = normalized.indexOf(t.name);
        if (idx >= 0) {
          rawTokens.splice(idx, 1);
        } else if (new Set(normalized).size < 12) {
          rawTokens.push(t.name);
        }
        targetInput.value = rawTokens.join(', ');
        targetInput.focus();
      }, 'org-chip topic');
      row.append(chip);
    }
    return row;
  }

  function openOrganize(item) {
    const form = node('form');
    const colList = collectionDatalist('organize-collections-list');
    const colInput = formField(form, 'Collection (optional)', node('input', {
      id: 'organize-collection', value: item.collection || '', maxLength: 60,
      placeholder: 'e.g. catalyst-fast', autocomplete: 'off',
    }));
    colInput.setAttribute('list', colList.id);
    form.append(colList);
    const topicsInput = formField(form, 'Topics (comma- or space-separated)', node('input', {
      id: 'organize-topics', value: formatTopics(item.topics), maxLength: 520,
      placeholder: 'e.g. architecture, proposal, c11', autocomplete: 'off',
    }));
    const hints = topicSuggestions(topicsInput);
    if (hints) form.append(hints);
    const projectInput = formField(form, 'Repository (optional, owner/name)', node('input', {
      id: 'organize-project', value: item.project || '', maxLength: 200,
      placeholder: 'e.g. craft-design-group/catalyst', autocomplete: 'off',
    }));
    form.append(node('p', { className: 'explain', textContent: 'Collections group artifacts into one primary project bucket. Topics are lowercase tags for slicing across collections. Leave Collection empty to clear it.' }));
    submit(form, 'Save organization', async () => {
      const parsedTopics = parseTopicInput(topicsInput.value);
      if ('error' in parsedTopics) throw new Error(parsedTopics.error);
      const collection = colInput.value.trim() || null;
      const project = projectInput.value.trim() || null;
      await api(`/api/artifacts/${encodeURIComponent(item.id)}/manage`, {
        method: 'PATCH',
        body: { collection, topics: parsedTopics.value, project },
      });
      notify('Organization updated.');
    });
    openDialog('Organize artifact', form);
    colInput.focus();
  }

  function openBulkOrganize(ids, mode = 'collection') {
    if (!ids.length) return;
    const form = node('form');
    const countLabel = `${ids.length} artifact${ids.length === 1 ? '' : 's'}`;
    if (mode === 'collection') {
      const colList = collectionDatalist('bulk-collections-list');
      const colInput = formField(form, `Collection for ${countLabel}`, node('input', {
        id: 'bulk-collection-input', maxLength: 60,
        placeholder: 'Collection name (leave blank to clear)', autocomplete: 'off',
      }));
      colInput.setAttribute('list', colList.id);
      form.append(colList);
      form.append(node('p', { className: 'explain', textContent: 'Leave the field blank and save to remove the collection from all selected artifacts.' }));
      submit(form, 'Apply collection', async () => {
        const collection = colInput.value.trim() || null;
        await api('/api/artifacts/organize', { method: 'POST', body: { ids, collection } });
        onOrganized?.();
        notify(collection ? `Moved ${countLabel} to ${collection}.` : `Cleared collection on ${countLabel}.`);
      });
      openDialog(`Set collection (${countLabel})`, form);
      colInput.focus();
      return;
    }
    const addInput = formField(form, `Add topics to ${countLabel}`, node('input', {
      id: 'bulk-add-topics', maxLength: 520,
      placeholder: 'e.g. architecture, proposal', autocomplete: 'off',
    }));
    const addHints = topicSuggestions(addInput);
    if (addHints) form.append(addHints);
    const removeInput = formField(form, `Remove topics from ${countLabel} (optional)`, node('input', {
      id: 'bulk-remove-topics', maxLength: 520,
      placeholder: 'e.g. draft', autocomplete: 'off',
    }));
    form.append(node('p', { className: 'explain', textContent: 'Existing topics on each artifact are kept unless listed in Remove topics.' }));
    submit(form, 'Update topics', async () => {
      const add = parseTopicInput(addInput.value);
      if ('error' in add) throw new Error(add.error);
      const remove = parseTopicInput(removeInput.value);
      if ('error' in remove) throw new Error(remove.error);
      if (!add.value.length && !remove.value.length) throw new Error('Enter at least one topic to add or remove.');
      await api('/api/artifacts/organize', {
        method: 'POST',
        body: { ids, ...(add.value.length ? { addTopics: add.value } : {}), ...(remove.value.length ? { removeTopics: remove.value } : {}) },
      });
      onOrganized?.();
      notify(`Updated topics on ${countLabel}.`);
    });
    openDialog(`Update topics (${countLabel})`, form);
    addInput.focus();
  }

  function openRename(item) {
    const form = node('form');
    const title = formField(form, 'Artifact title', node('input', { id: 'rename-title', value: item.title || '', required: true, maxLength: 200 }));
    submit(form, 'Save title', async () => {
      const value = title.value.trim();
      if (!value) throw new Error('Enter an artifact title.');
      await api(`/api/artifacts/${encodeURIComponent(item.id)}/manage`, { method: 'PATCH', body: { title: value } });
      notify('Title updated.');
    });
    openDialog('Rename artifact', form);
    title.focus(); title.select();
  }

  function openExpiration(item) {
    const form = node('form');
    const mode = node('select', { id: 'expiration-mode' },
      node('option', { value: 'date', textContent: 'Expire on a date' }), node('option', { value: 'never', textContent: 'Never expires' }));
    const date = node('input', { id: 'expiration-date', type: 'datetime-local', step: '1', required: true });
    if (item.expiresAt) date.value = localDateTimeValue(item.expiresAt);
    mode.value = item.expiresAt ? 'date' : 'never';
    // The label belongs to the field: hiding only the input would leave it
    // orphaned above an empty gap, so the whole wrapper goes with it.
    const dateField = node('div', { id: 'expiration-date-field' },
      node('label', { htmlFor: 'expiration-date', textContent: 'Date and time' }), date);
    const showDate = (focus) => {
      const never = mode.value === 'never';
      dateField.hidden = never;
      date.disabled = never;
      if (!never && focus) date.focus();
    };
    mode.addEventListener('change', () => showDate(true));
    formField(form, 'Expiration', mode);
    showDate(false);
    form.append(dateField);
    form.append(node('p', { className: 'explain', id: 'expiration-zone', textContent: `Times use this browser's time zone (${timeZoneName()}); the artifact expires at that instant everywhere. Expiration removes the artifact and its history from the library and stops its links. It does not unpublish independent public copies.` }));
    const current = item.expiresAt ? `Currently expires ${dateTimeText(item.expiresAt)}.` : 'This artifact does not expire.';
    form.append(node('p', { className: 'muted', textContent: current }));
    submit(form, 'Save expiration', async () => {
      let expiresAt;
      if (mode.value === 'never') expiresAt = null;
      else {
        if (!date.value) throw new Error('Choose a date and time, or choose Never expires.');
        const chosen = new Date(date.value);
        if (Number.isNaN(chosen.getTime())) throw new Error('Choose a valid date and time.');
        if (chosen.getTime() <= Date.now()) throw new Error('Choose a time in the future. Past dates would expire the artifact at once.');
        expiresAt = chosen.toISOString();
      }
      const result = await api(`/api/artifacts/${encodeURIComponent(item.id)}/manage`, { method: 'PATCH', body: { expiresAt } });
      // A 202 means the deadline is stored but the library has not caught up yet:
      // saying it was saved would claim more than the server confirmed.
      if (result?.expirationPending) notify('Expiration update accepted. The library is still updating; refresh shortly.');
      else notify(expiresAt ? 'Expiration saved.' : 'Expiration cleared. This artifact will not expire.');
    });
    openDialog('Expiration', form);
    if (mode.value === 'date') { date.focus(); date.select?.(); } else mode.focus();
  }

  async function openSharing(item) {
    const seq = openDialog('Manage access', node('p', { className: 'muted', textContent: 'Loading people and permissions…' }));
    try {
      const data = await api(`/api/artifacts/${encodeURIComponent(item.id)}/sharing`);
      if (seq !== dialogSequence || !$('dialog').open) return;
      const body = $('dialog-body');
      const eligible = (data.users || []).filter(p => p.id !== data.ownerId);
      body.replaceChildren(node('p', { textContent: item.title || 'Untitled artifact' }),
        node('p', { className: 'notice', textContent: 'The creator and instance owner can manage this artifact. Named people below have separate view or edit access. Existing capability links keep working; removing someone here does not revoke a link they already have.' }));
      const grants = node('div');
      for (const grant of data.grants) {
        const permission = node('select', { ariaLabel: `Access for ${grant.email}` },
          node('option', { value: 'read', textContent: 'Can view' }), node('option', { value: 'write', textContent: 'Can edit' }));
        permission.value = grant.permission;
        permission.addEventListener('change', () => dialogTask(async () => {
          await api(`/api/artifacts/${encodeURIComponent(item.id)}/sharing`, { method: 'PUT', body: { userId: grant.userId, permission: permission.value } });
          notify('Access updated.');
          await openSharing(item);
        }, { close: false, reload: false }));
        const remove = button('×', () => confirmAction('Remove named access?', `${grant.email} will lose named access to “${item.title}”. Existing capability links will still work.`, 'Remove access', async () => {
          await api(`/api/artifacts/${encodeURIComponent(item.id)}/sharing`, { method: 'PUT', body: { userId: grant.userId, permission: null } });
          notify('Named access removed.');
          await openSharing(item);
        }, false, { close: false, reload: true }), 'icon-button');
        remove.setAttribute('aria-label', `Remove access for ${grant.email}`);
        grants.append(node('div', { className: 'grant' }, node('div', { className: 'identity' }, node('strong', { textContent: grant.name || grant.email }), node('small', { textContent: grant.email + (grant.status === 'invited' ? ' · Invited — waiting for sign-in' : grant.status === 'disabled' ? ' · Suspended' : '') })), permission, remove));
      }
      body.append(grants);
      const available = eligible.filter(p => !data.grants.some(g => g.userId === p.id));
      if (available.length) {
        const form = node('form');
        const person = formField(form, 'Add a person', node('select', { id: 'share-person', required: true }));
        person.replaceChildren(...available.map(p => node('option', {
          value: p.id,
          textContent: (p.name ? `${p.name} (${p.email})` : p.email) + (p.status === 'invited' ? ' — Invited' : ''),
        })));
        const permission = formField(form, 'Permission', node('select', { id: 'share-permission' },
          node('option', { value: 'read', textContent: 'Can view' }), node('option', { value: 'write', textContent: 'Can edit' })));
        submit(form, 'Grant access', async () => {
          await api(`/api/artifacts/${encodeURIComponent(item.id)}/sharing`, { method: 'PUT', body: { userId: person.value, permission: permission.value } });
          notify('Access granted.');
          await openSharing(item);
        }, false, { close: false, reload: true });
        body.append(form, node('p', { className: 'explain', textContent: 'Invited people can be added now. Their access becomes usable when they complete sign-in. Suspended accounts cannot receive new access.' }));
      } else body.append(node('p', { className: 'explain', textContent: 'No other invited or active members are available to add. The instance owner can invite more people.' }));
    } catch (err) {
      if (seq !== dialogSequence) return;
      $('dialog-body').replaceChildren();
      message('dialog-error', err.message);
      if (err.status === 403 || err.status === 404) clearStaleList();
    }
  }

  async function openTransfer(item) {
    const seq = openDialog('Transfer ownership', node('p', { textContent: 'Loading accounts…' }));
    try {
      const users = await loadPeople();
      if (seq !== dialogSequence || !$('dialog').open) return;
      const eligible = users.filter(p => p.status === 'active' && p.id !== item.ownerId);
      if (!eligible.length) { $('dialog-body').replaceChildren(node('p', { textContent: 'No other active account is available. Invite or reactivate a member first.' })); return; }
      const form = node('form');
      form.append(node('p', { textContent: `Choose a new owner for “${item.title}”. Transfer clears all named grants. Existing capability links remain valid.` }));
      const target = formField(form, 'New owner', node('select', { id: 'transfer-owner', required: true }));
      setOptions(target, eligible);
      const check = node('input', { type: 'checkbox', id: 'transfer-confirm', required: true });
      form.append(node('label', { className: 'check-label', htmlFor: check.id }, check, 'I understand named sharing will be cleared.'));
      form.append(node('p', { className: 'explain', textContent: 'Only active members can take ownership. Invited and suspended accounts are not listed.' }));
      submit(form, 'Transfer ownership', async () => {
        await api(`/api/artifacts/${encodeURIComponent(item.id)}/manage`, { method: 'PATCH', body: { ownerId: target.value } });
        notify('Ownership transferred. Named sharing cleared.');
      });
      $('dialog-body').replaceChildren(form);
    } catch (err) { if (seq === dialogSequence) message('dialog-error', err.message); }
  }

  function openDelete(item) {
    const form = node('form');
    form.append(node('p', { textContent: `Move “${item.title}” to the recycle bin? Its links stop working now. You can restore it, with its history, from the recycle bin for 30 days; after that it is deleted for good. Independent public copies remain published; unpublish them from Published links.` }));
    const input = formField(form, 'Type DELETE to confirm', node('input', { id: 'delete-confirm', required: true, autocomplete: 'off', pattern: 'DELETE' }));
    const cancel = button('Cancel', () => closeDialog());
    const confirm = submit(form, 'Move to recycle bin', async () => {
      if (input.value !== 'DELETE') throw new Error('Type DELETE to confirm.');
      await api(`/api/artifacts/${encodeURIComponent(item.id)}`, { method: 'DELETE' });
      notify('Artifact moved to the recycle bin.');
    }, true);
    confirm.classList.remove('full');
    form.append(node('div', { className: 'actions' }, cancel, confirm));
    openDialog('Delete artifact', form);
    cancel.focus();
  }

  function openManage(item) {
    if (item.binnedAt) return openBinned(item);
    const user = getUser();
    const details = node('dl', { className: 'details-grid' });
    for (const [label, value] of [
      ['Owner', mine(item) ? 'You' : item.ownerName || 'Instance owner'],
      ['Visibility', item.visibility === 'shared' ? 'Shared' : 'Private'],
      // Your own access is only news when the artifact is someone else's.
      ...(item.canManage ? [] : [['Access', item.permission === 'write' ? 'Can edit' : 'Can view']]),
      ['Status', item.dormantAt ? 'Dormant, read-only until its next edit or comment' : item.archived ? 'Archived' : 'Active'],
      ...(item.collection ? [['Collection', item.collection]] : []),
      ...(item.topics?.length ? [['Topics', item.topics.map(t => `#${t}`).join(' ')]] : []),
      ...(item.canManage && item.project ? [['Repository', item.project]] : []),
      ['Updated', dateText(item.updatedAt)],
      ['Created', dateText(item.createdAt)],
      ['Expires', item.expiresAt ? dateTimeText(item.expiresAt) : 'Does not expire'],
    ]) details.append(node('dt', { textContent: label }), node('dd', { textContent: value }));
    const actions = node('div', { className: 'manage-actions' },
      node('a', { className: 'button-link', href: viewerUrl(item), textContent: 'Open artifact and history' }),
      button(item.starred ? 'Unstar artifact' : 'Star artifact', () => dialogTask(async () => {
        await api(`/api/artifacts/${encodeURIComponent(item.id)}/star`, { method: 'PUT', body: { starred: !item.starred } });
        notify(item.starred ? 'Artifact unstarred.' : 'Artifact starred.');
      })));
    if (item.canManage) {
      actions.append(button('Organize…', () => openOrganize(item)), button('Manage access', () => openSharing(item)), button('Rename', () => openRename(item)),
        button('Expiration', () => openExpiration(item)),
        button(item.archived ? 'Restore to library' : 'Archive artifact', () => confirmAction(item.archived ? 'Restore artifact?' : 'Archive artifact?',
          item.archived ? 'This artifact will return to the library. Its existing sharing stays the same.' : 'This hides the artifact from the default library. Existing links and named access will still work. You can restore it from Archived; the instance owner can also restore it from Every artifact.',
          item.archived ? 'Restore artifact' : 'Archive artifact', async () => {
            await api(`/api/artifacts/${encodeURIComponent(item.id)}/manage`, { method: 'PATCH', body: { archived: !item.archived } });
            notify(item.archived ? 'Artifact restored.' : 'Artifact archived.');
          })));
      if (item.dormantAt) actions.append(button('Wake artifact', () => dialogTask(async () => {
        await api(`/api/artifacts/${encodeURIComponent(item.id)}/wake`, { method: 'POST' });
        notify('Artifact awake. Its history and comments are back.');
      })));
      if (user.role === 'owner') actions.append(button('Transfer ownership', () => openTransfer(item)));
      actions.append(button('Delete artifact…', () => openDelete(item), 'danger'));
    }
    openDialog(item.title || 'Untitled artifact', details, actions, node('p', { className: 'explain', textContent: 'Private means hidden from other members, not from the instance owner. Capability links grant separate access; changing named sharing does not revoke those links.' }));
  }

  function openSuspend(person) {
    const suspended = person.status === 'disabled';
    confirmAction(suspended ? 'Reactivate account?' : 'Suspend account?', suspended
      ? `${person.email} can sign in again. Previously revoked API credentials remain revoked.`
      : `${person.email} will be signed out everywhere and all their API credentials revoked. Their artifacts will remain in the instance. Previously issued artifact capability links still work; suspension does not revoke those links.`,
    suspended ? 'Reactivate account' : 'Suspend account', async () => {
      await api(`/api/people/${encodeURIComponent(person.id)}`, { method: 'PATCH', body: { status: suspended ? 'active' : 'disabled' } });
      notify(suspended ? 'Account reactivated.' : 'Account suspended.');
    }, !suspended);
  }

  function openInvite() {
    const form = node('form');
    form.append(node('p', { className: 'muted', textContent: 'They’ll receive a one-time link to their own library. Artifacts are shared separately.' }));
    const email = formField(form, 'Email address', node('input', { id: 'invite-email', type: 'email', required: true, maxLength: 254, autocomplete: 'email' }));
    const name = formField(form, 'Name (optional)', node('input', { id: 'invite-name', maxLength: 100, autocomplete: 'name' }));
    submit(form, 'Send invitation', async () => {
      await api('/api/invitations', { method: 'POST', body: { email: email.value.trim(), name: name.value.trim() } });
      notify('Invitation sent.');
    });
    openDialog('Invite someone', form);
    email.focus();
  }

  function openUpload() {
    const form = node('form');
    form.append(node('p', { className: 'muted', textContent: 'Choose an HTML page, or the page with the files it uses: images, styles, scripts, fonts, video, and data such as .wasm modules or SQLite databases. The page must be index.html or the only HTML file. It will be private to you and the instance owner.' }));
    const files = formField(form, 'Files', node('input', { id: 'upload-files', type: 'file', multiple: true }));
    const folder = formField(form, 'Or a whole folder', node('input', { id: 'upload-folder', type: 'file' }));
    folder.webkitdirectory = true;
    const chosen = node('p', { className: 'tiny', role: 'status' });
    form.append(chosen);
    const title = formField(form, 'Artifact title', node('input', { id: 'upload-title', required: true, maxLength: 200 }));
    const colList = collectionDatalist('upload-collections-list');
    const collection = formField(form, 'Collection (optional)', node('input', { id: 'upload-collection', maxLength: 60, placeholder: 'e.g. catalyst-fast', autocomplete: 'off' }));
    collection.setAttribute('list', colList.id);
    form.append(colList);
    const topics = formField(form, 'Topics (optional)', node('input', { id: 'upload-topics', maxLength: 520, placeholder: 'e.g. architecture, proposal', autocomplete: 'off' }));
    const ttl = formField(form, 'Lifespan', node('select', { id: 'upload-ttl' },
      node('option', { value: 'never', textContent: 'Never expires (for sharing or reference)' }),
      node('option', { value: '86400', textContent: '24 hours (short-lived / sign-off)' }),
      node('option', { value: '604800', textContent: '7 days' }),
      node('option', { value: '2592000', textContent: '30 days' })));
    let selection = [];
    for (const [input, other] of [[files, folder], [folder, files]]) input.addEventListener('change', () => {
      other.value = '';
      selection = [...input.files];
      const size = selection.reduce((n, f) => n + f.size, 0);
      chosen.textContent = selection.length ? `${selection.length} file${selection.length === 1 ? '' : 's'}, ${size < 1048576 ? `${Math.ceil(size / 1024)} KB` : `${(size / 1048576).toFixed(1)} MB`}` : '';
      const first = selection[0];
      if (!title.value && first) title.value = (first.webkitRelativePath ? first.webkitRelativePath.split('/')[0] : first.name.replace(/\.[^.]*$/, '')).slice(0, 200);
      message('dialog-error');
      if (selection.length) {
        const names = selection.map(f => (f.webkitRelativePath ? f.webkitRelativePath.split('/').slice(1).join('/') : f.name)).filter(p => p && !/(^|\/)\./.test(p));
        const hasIndex = names.includes('index.html');
        const rootHtml = names.filter(p => /\.html?$/i.test(p) && !p.includes('/'));
        if (!hasIndex && rootHtml.length !== 1) {
          message('dialog-error', rootHtml.length ? 'Several HTML files were chosen: name the page index.html.' : 'Choose an HTML page (.html), with any files it uses.');
        } else {
          const inlineEstimate = selection.reduce((n, f) => {
            const p = f.webkitRelativePath ? f.webkitRelativePath.split('/').slice(1).join('/') : f.name;
            return n + (p && !/(^|\/)\./.test(p) && f.size <= 256 * 1024 && /\.(?:html?|css|m?js|json|svg|txt|md|csv)$/i.test(p) ? f.size : 0);
          }, 0);
          if (inlineEstimate > 7 * 1024 * 1024) message('dialog-error', 'The HTML, CSS and other text files must be no larger than 7 MB together.');
        }
      }
    });
    submit(form, 'Publish artifact', async () => {
      if (!selection.length) throw new Error('Choose the files to publish.');
      const trimmed = title.value.trim();
      if (!trimmed) throw new Error('Enter an artifact title.');
      const picked = withEntry(await readFileList(selection));
      if (!picked['index.html'].length) throw new Error('The HTML page is empty.');
      // Images, data and large files go to storage first; the rest travels as
      // base64 in one JSON request, which must fit the server's 10 MB body cap.
      const inline = Object.entries(picked).reduce((n, [path, bytes]) => n + (isBlob(path, bytes) ? 0 : bytes.length), 0);
      if (inline > 7 * 1024 * 1024) throw new Error('The HTML, CSS and other text files must be no larger than 7 MB together.');
      const stored = await withBlobs(picked, '/api/blobs', '', path => { chosen.textContent = `Uploading ${path}…`; });
      chosen.textContent = 'Publishing…';
      const parsedTopics = parseTopicInput(topics.value);
      if ('error' in parsedTopics) throw new Error(parsedTopics.error);
      const col = collection.value.trim() || null;
      const ttlSeconds = ttl.value === 'never' ? null : Number(ttl.value);
      await api('/api/artifacts', { method: 'POST', body: { title: trimmed, ttlSeconds, ...(col ? { collection: col } : {}), ...(parsedTopics.value.length ? { topics: parsedTopics.value } : {}), files: encodeFiles(stored) } });
      onPublished();
      notify('Artifact published. Find it in Created by me.');
    });
    openDialog('Publish artifact', form);
    files.focus();
  }

  function openCreateCredential() {
    const form = node('form');
    form.append(node('p', { className: 'muted', textContent: 'A credential acts as your account. Give each device or integration its own name. Keep it private.' }));
    const name = formField(form, 'Credential name', node('input', { id: 'credential-name', required: true, maxLength: 100, placeholder: 'Laptop CLI', autocomplete: 'off' }));
    const access = formField(form, 'Access', node('select', { id: 'credential-access' },
      node('option', { value: 'full', textContent: 'Full: publish, update and manage your artifacts' }),
      node('option', { value: 'read', textContent: 'Read only: for agents that read pages shared with you' })));
    const create = node('button', { type: 'submit', className: 'primary full', textContent: 'Create credential' });
    form.append(create);
    form.addEventListener('submit', e => {
      e.preventDefault();
      dialogTask(async () => {
        if (!name.value.trim()) throw new Error('Enter a credential name.');
        const epoch = getEpoch(), seq = dialogSequence;
        const data = await api('/api/credentials', { method: 'POST', body: { name: name.value.trim(), access: access.value } });
        if (epoch !== getEpoch() || seq !== dialogSequence) return;
        // Never persist the secret, put it in a URL, or send it into an artifact.
        const secret = node('div', { className: 'secret', textContent: data.token, tabIndex: 0, ariaLabel: 'New API credential' });
        const copy = button('Copy credential', async () => {
          try { await navigator.clipboard.writeText(data.token); copy.textContent = 'Copied'; }
          catch { message('dialog-error', 'Clipboard unavailable. Select and copy the credential above.'); }
        });
        openDialog('Save your credential now', node('p', { className: 'notice', textContent: 'This is the only time this credential will be shown. Save it in your secret manager before closing.' }),
          secret, node('div', { className: 'actions' }, copy, button('I’ve saved it', () => closeDialog())),
          node('p', { className: 'explain', textContent: 'Never include your credential in HTML, URLs, screenshots, or shared files.' }),
          data.access === 'read' ? agentReadGuide(notify) : cliSetupGuide(notify));
      }, { close: false, reload: true });
    });
    openDialog('Create API credential', form);
    name.focus();
  }

  return { openDialog, closeDialog, confirmAction, openManage, openOrganize, openBulkOrganize, openSharing, openSuspend, openInvite, openUpload, openCreateCredential };
}
