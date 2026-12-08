/**
 * Share popover controller: capability links (read, clean, comment, edit, Fossil),
 * named People grants, and Public snapshots.
 */

import { Artifact, fragment } from '../client.js';
import { preparePublication } from '../export.js';
import { $, confirmDialog, el, notice, shortId } from './dom.js';

function personName(user) {
  return user.name && user.name !== user.email ? user.name : user.email || 'Signed-in account';
}

function chevronSvg() {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('width', '12');
  svg.setAttribute('height', '12');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(ns, 'path');
  path.setAttribute('d', 'm9 6 6 6-6 6');
  svg.append(path);
  return svg;
}

export function createShareController({
  getArt, setArt, getInfo, getAccountInfo, getShown, getLink, setLink,
  getSessionEditToken, setSessionEditToken, getEpoch, getAccountId, stillCurrent,
  shareAuthority, confirmAccount, managementAuthorization, manageRequest, managePath,
  linkWith, cleanLinkWith, getGuestUI,
}) {
  let people = { grants: [], users: [], ownerId: '' };
  let peopleLoading = false; // a refresh of the list is in flight
  let peopleSaving = false;  // a grant change is in flight
  let peopleError = '';
  let peopleLoaded = false;

  let shareTab = 'links'; // 'links' | 'people' | 'public'
  let shareShowUrls = false;
  let cleanModeChecked = false;
  let moreLinksOpen = false;
  let guestCount = 0;

  let commentRenew = { state: 'idle', timer: 0, error: '' };
  let editLinkState = { busy: false, error: '' };
  let cleanLinkState = { state: 'idle', timer: 0, error: '' };
  let shortLinks = { read: null, clean: null };
  let shortLinksLoaded = false;
  let shortLinkState = { busy: false, error: '' };

  let publications = [];
  let publicationCursor = '';
  let publicationBusy = false;
  let publicationLoading = false;

  function syncShareTabs() {
    const canManage = shareAuthority().canManage;
    if (!canManage) shareTab = 'links';
    $('shareTabs').hidden = !canManage;
    const peopleTotal = people.grants.length + guestCount;
    $('peopleTabCount').textContent = peopleTotal ? String(peopleTotal) : '';
    const livePubs = publications.filter(p => p.status === 'live').length;
    $('publicTabCount').textContent = livePubs ? String(livePubs) : '';
    for (const [name, tabId, paneId] of [
      ['links', 'shareTabLinks', 'linksSection'],
      ['people', 'shareTabPeople', 'peopleSection'],
      ['public', 'shareTabPublic', 'publicationSection'],
    ]) {
      const selected = canManage ? shareTab === name : name === 'links';
      $(tabId).setAttribute('aria-selected', String(selected));
      $(paneId).hidden = !selected;
    }
  }

  for (const [tabId, name] of [['shareTabLinks', 'links'], ['shareTabPeople', 'people'], ['shareTabPublic', 'public']]) {
    $(tabId).addEventListener('click', () => {
      shareTab = name;
      syncShareTabs();
    });
  }
  $('shareTabs').addEventListener('keydown', e => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    const tabs = ['shareTabLinks', 'shareTabPeople', 'shareTabPublic'];
    const i = tabs.indexOf(document.activeElement?.id);
    if (i < 0) return;
    e.preventDefault();
    const next = tabs[(i + (e.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length];
    $(next).click();
    $(next).focus();
  });
  $('toggleShareUrls').addEventListener('click', () => {
    shareShowUrls = !shareShowUrls;
    $('toggleShareUrls').setAttribute('aria-pressed', String(shareShowUrls));
    $('toggleShareUrls').textContent = shareShowUrls ? 'Hide URLs' : 'Show URLs';
    renderShare();
  });

  /** One compact labelled share row with a Copy button (URL input revealed on demand or clipboard fallback). */
  function shareRow(id, label, hint, value, { secret = false, qualifier = '' } = {}) {
    const input = el('input', { id, readOnly: true, value, 'aria-label': `${label} URL` });
    const copy = el('button', { type: 'button', textContent: 'Copy' });
    const copyWrap = el('div', { className: shareShowUrls ? 'copy urls-open' : 'copy' }, input, copy);
    copy.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(value);
        copy.textContent = 'Copied';
        setTimeout(() => { copy.textContent = 'Copy'; }, 1500);
      } catch {
        copyWrap.classList.add('urls-open');
        input.select();
      }
    });
    const tag = qualifier || (secret ? 'Private' : '');
    const head = el('div', { className: 'share-row-top' },
      el('label', { htmlFor: id },
        el('span', {}, label, tag ? el('span', { className: 'private', textContent: `· ${tag}` }) : null),
        el('span', { className: 'hint', textContent: hint })),
      shareShowUrls ? null : copyWrap);
    return el('div', { className: 'share-row' }, head, shareShowUrls ? copyWrap : null);
  }

  function setKnownToken(key, value) {
    const info = getInfo(), accountInfo = getAccountInfo();
    if (info) { if (value) info[key] = value; else delete info[key]; }
    if (accountInfo) { if (value) accountInfo[key] = value; else delete accountInfo[key]; }
  }

  async function linkMutation(suffix, method, artCall) {
    const auth = shareAuthority();
    if (auth.useAccountManage || !getLink()?.token) return manageRequest(managePath(suffix), { method, allowWrite: true });
    return artCall();
  }

  function commentLinkRow(commentToken) {
    const row = shareRow('commentLink', 'Comment link', 'Comment, attach files, resolve threads, and wake responders.', linkWith(commentToken), { secret: true });
    const label = { idle: commentRenew.error || 'New link', asking: 'Old link stops working. Replace?', busy: 'Replacing…' }[commentRenew.state];
    const renew = el('button', { type: 'button', className: 'renew text-btn', textContent: label, disabled: commentRenew.state === 'busy' });
    renew.addEventListener('click', async () => {
      clearTimeout(commentRenew.timer);
      if (commentRenew.state === 'idle') {
        commentRenew = { state: 'asking', error: '', timer: setTimeout(() => { commentRenew = { state: 'idle', timer: 0, error: '' }; renderShare(); }, 10000) };
        renderShare();
        return;
      }
      commentRenew = { state: 'busy', timer: 0, error: '' };
      renderShare();
      const epoch = getEpoch(), owner = getAccountId(), id = getArt().id;
      try {
        const res = await linkMutation('comment-link', 'POST', () => getArt().newCommentLink());
        if (shareAuthority().useAccountManage && (!stillCurrent(epoch, owner) || getArt()?.id !== id)) return;
        setKnownToken('commentToken', res.commentToken);
        commentRenew = { state: 'idle', timer: 0, error: '' };
      } catch (e) {
        if (shareAuthority().useAccountManage && (!stillCurrent(epoch, owner) || getArt()?.id !== id)) return;
        commentRenew = { state: 'idle', timer: 0, error: `Could not replace: ${e.message}` };
      }
      renderShare();
    });
    row.append(el('div', { className: 'share-row-actions' }, renew));
    return row;
  }

  async function rotateEditLink() {
    if (editLinkState.busy) return;
    const auth = shareAuthority();
    if (!auth.canEditLink) return;
    const ok = await confirmDialog({
      title: auth.editToken ? 'Replace edit link?' : 'Generate a new edit link?',
      body: 'This creates a new edit link and editor Fossil clone URL. Any previous edit link or editor Fossil clone credentials will stop working immediately.',
      confirmLabel: auth.editToken ? 'Replace edit link' : 'Generate edit link',
      danger: true,
    });
    if (!ok) return;
    editLinkState = { busy: true, error: '' };
    renderShare();
    const epoch = getEpoch(), owner = getAccountId(), id = getArt().id;
    try {
      const res = auth.canManage
        ? await manageRequest(managePath('edit-link'), { method: 'POST' })
        : await getArt().newEditLink();
      if (auth.canManage && (!stillCurrent(epoch, owner) || getArt()?.id !== id)) return;
      const info = getInfo(), link = getLink();
      if (info?.role === 'write' && link?.token) {
        const nextLink = { ...link, token: res.editToken };
        setLink(nextLink);
        setArt(new Artifact(location.origin, id, res.editToken));
        history.replaceState(null, '', fragment(nextLink));
        setSessionEditToken('');
      } else {
        setSessionEditToken(res.editToken);
      }
      moreLinksOpen = true;
      editLinkState = { busy: false, error: '' };
      notice('New edit link generated. Previous edit links stopped working.');
    } catch (e) {
      if (auth.canManage && (!stillCurrent(epoch, owner) || getArt()?.id !== id)) return;
      editLinkState = { busy: false, error: `Could not generate edit link: ${e.message}` };
    }
    renderShare();
  }

  function editLinkRow(editToken) {
    const row = shareRow('editLink', 'Edit link', 'Can publish new versions and delete. Share only with editors.', linkWith(editToken), { secret: true });
    const renew = el('button', {
      id: 'renewEditLink',
      type: 'button',
      className: 'renew text-btn',
      textContent: editLinkState.busy ? 'Replacing…' : (editLinkState.error || 'New link'),
      disabled: editLinkState.busy,
    });
    renew.addEventListener('click', () => rotateEditLink());
    row.append(el('div', { className: 'share-row-actions' }, renew));
    return row;
  }

  function generateEditLinkRow() {
    const btn = el('button', {
      id: 'generateEditLink',
      type: 'button',
      textContent: editLinkState.busy ? 'Generating…' : 'Generate',
      disabled: editLinkState.busy,
    });
    btn.addEventListener('click', () => rotateEditLink());
    const head = el('div', { className: 'share-row-top' },
      el('label', { htmlFor: 'generateEditLink' },
        el('span', {}, 'Edit link', el('span', { className: 'private', textContent: '· Private' })),
        el('span', { className: 'hint', textContent: 'Publish new versions, delete, and clone with Fossil. Not stored — generating one replaces any previous edit link.' })),
      el('div', { className: 'copy' }, btn));
    const row = el('div', { className: 'share-row' }, head);
    if (editLinkState.error) row.append(el('p', { className: 'clean-note danger', textContent: editLinkState.error }));
    return row;
  }

  function readLinkRow(readToken, canManageClean, cleanToken) {
    const usingClean = canManageClean && cleanModeChecked && Boolean(cleanToken);
    const url = usingClean ? cleanLinkWith(cleanToken) : linkWith(readToken);
    const hint = usingClean
      ? 'Latest version only · no toolbar, version history, or comments.'
      : 'All versions and comments, no edit.';
    const row = shareRow('readLink', 'Read link', hint, url, { qualifier: usingClean ? 'Clean' : '' });
    if (!canManageClean) return row;

    const busy = cleanLinkState.state === 'busy';
    const checkbox = el('input', { id: 'cleanModeCheckbox', type: 'checkbox', checked: usingClean, disabled: busy });
    checkbox.addEventListener('change', async () => {
      clearTimeout(cleanLinkState.timer);
      if (!checkbox.checked) {
        cleanModeChecked = false;
        cleanLinkState = { state: 'idle', timer: 0, error: '' };
        renderShare();
        return;
      }
      if (shareAuthority().cleanToken) {
        cleanModeChecked = true;
        cleanLinkState = { state: 'idle', timer: 0, error: '' };
        renderShare();
        return;
      }
      cleanLinkState = { state: 'busy', timer: 0, error: '' };
      renderShare();
      const epoch = getEpoch(), owner = getAccountId(), id = getArt().id;
      try {
        const res = await linkMutation('clean-link', 'POST', () => getArt().newCleanLink());
        if (shareAuthority().useAccountManage && (!stillCurrent(epoch, owner) || getArt()?.id !== id)) return;
        setKnownToken('cleanToken', res.cleanToken);
        cleanModeChecked = true;
        cleanLinkState = { state: 'idle', timer: 0, error: '' };
      } catch (e) {
        if (shareAuthority().useAccountManage && (!stillCurrent(epoch, owner) || getArt()?.id !== id)) return;
        cleanModeChecked = false;
        cleanLinkState = { state: 'idle', timer: 0, error: `Could not enable clean link: ${e.message}` };
      }
      renderShare();
    });
    const checkLabel = el('label', { className: 'clean-check', htmlFor: 'cleanModeCheckbox' },
      checkbox,
      document.createTextNode(busy ? 'Enabling clean link…' : 'Hide toolbar, history & comments'));
    const checkRow = el('div', { className: 'clean-check-row' }, checkLabel);

    if (usingClean) {
      const label = { idle: cleanLinkState.error || 'New link', asking: 'Old link stops working. Replace?', busy: 'Working…' }[cleanLinkState.state];
      const renew = el('button', { id: 'renewCleanLink', type: 'button', className: 'text-btn', textContent: label, disabled: busy });
      renew.addEventListener('click', async () => {
        clearTimeout(cleanLinkState.timer);
        if (cleanLinkState.state === 'idle') {
          cleanLinkState = { state: 'asking', error: '', timer: setTimeout(() => { cleanLinkState = { state: 'idle', timer: 0, error: '' }; renderShare(); }, 10000) };
          renderShare();
          return;
        }
        cleanLinkState = { state: 'busy', timer: 0, error: '' };
        renderShare();
        const epoch = getEpoch(), owner = getAccountId(), id = getArt().id;
        try {
          const res = await linkMutation('clean-link', 'POST', () => getArt().newCleanLink());
          if (shareAuthority().useAccountManage && (!stillCurrent(epoch, owner) || getArt()?.id !== id)) return;
          setKnownToken('cleanToken', res.cleanToken);
          shortLinks = { ...shortLinks, clean: null };
          cleanLinkState = { state: 'idle', timer: 0, error: '' };
        } catch (e) {
          if (shareAuthority().useAccountManage && (!stillCurrent(epoch, owner) || getArt()?.id !== id)) return;
          cleanLinkState = { state: 'idle', timer: 0, error: `Could not replace: ${e.message}` };
        }
        renderShare();
      });
      const disable = el('button', { id: 'disableCleanLink', type: 'button', className: 'text-btn danger', textContent: 'Disable', disabled: busy });
      disable.addEventListener('click', async () => {
        if (!(await confirmDialog({
          title: 'Disable clean read link?',
          body: 'Existing clean read links will stop working immediately. Ordinary read links are unchanged.',
          confirmLabel: 'Disable',
          danger: true,
        }))) return;
        clearTimeout(cleanLinkState.timer);
        cleanLinkState = { state: 'busy', timer: 0, error: '' };
        renderShare();
        const epoch = getEpoch(), owner = getAccountId(), id = getArt().id;
        try {
          await linkMutation('clean-link', 'DELETE', () => getArt().revokeCleanLink());
          if (shareAuthority().useAccountManage && (!stillCurrent(epoch, owner) || getArt()?.id !== id)) return;
          setKnownToken('cleanToken', '');
          shortLinks = { ...shortLinks, clean: null };
          cleanModeChecked = false;
          cleanLinkState = { state: 'idle', timer: 0, error: '' };
        } catch (e) {
          if (shareAuthority().useAccountManage && (!stillCurrent(epoch, owner) || getArt()?.id !== id)) return;
          cleanLinkState = { state: 'idle', timer: 0, error: `Could not disable: ${e.message}` };
        }
        renderShare();
      });
      checkRow.append(el('div', { className: 'share-row-actions' }, renew, disable));
    }

    const box = el('div', { className: 'clean-option', 'data-active': String(usingClean) }, checkRow);
    if (!usingClean && cleanLinkState.error) {
      box.append(el('p', { className: 'clean-note danger', textContent: cleanLinkState.error }));
    } else if (!usingClean && cleanToken) {
      box.append(el('p', { className: 'clean-note', textContent: 'Clean link is still active for recipients who already have it. Check the box to copy or disable it.' }));
    }
    row.append(box);
    if (shareAuthority().canManage) row.append(shortLinkBox(usingClean ? 'clean' : 'read'));
    return row;
  }

  async function loadShortLinks(refetch = false) {
    if (!shareAuthority().canManage) return;
    if (shortLinksLoaded && !refetch) return;
    const epoch = getEpoch(), owner = getAccountId(), id = getArt()?.id;
    if (!id) return;
    try {
      const data = await manageRequest(managePath('short-links'));
      if (!stillCurrent(epoch, owner) || getArt()?.id !== id) return;
      shortLinks = { read: data?.read || null, clean: data?.clean || null };
      shortLinksLoaded = true;
      renderShare();
    } catch {
      // Keep Share usable even if short-links lookup fails.
    }
  }

  function shortLinkBox(mode) {
    const activeUrl = shortLinks[mode];
    const busy = shortLinkState.busy;
    const wrap = el('div', { className: 'short-link-box' });
    if (!activeUrl) {
      const createBtn = el('button', {
        id: 'createShortLink',
        type: 'button',
        className: 'text-btn',
        textContent: busy ? 'Creating…' : `Create short ${mode === 'clean' ? 'clean ' : ''}link`,
        disabled: busy,
      });
      createBtn.addEventListener('click', async () => {
        shortLinkState = { busy: true, error: '' };
        renderShare();
        const epoch = getEpoch(), owner = getAccountId(), id = getArt().id;
        try {
          const res = await manageRequest(managePath('short-link'), { method: 'POST', body: { mode } });
          if (!stillCurrent(epoch, owner) || getArt()?.id !== id) return;
          shortLinks = { ...shortLinks, [mode]: res.shortUrl };
          shortLinksLoaded = true;
          shortLinkState = { busy: false, error: '' };
          notice('Short link created.');
        } catch (e) {
          if (!stillCurrent(epoch, owner) || getArt()?.id !== id) return;
          shortLinkState = { busy: false, error: `Could not create short link: ${e.message}` };
        }
        renderShare();
      });
      wrap.append(createBtn);
    } else {
      const input = el('input', { id: 'shortLinkUrl', readOnly: true, value: activeUrl, 'aria-label': 'Short link URL' });
      const copy = el('button', { type: 'button', textContent: 'Copy' });
      copy.addEventListener('click', async () => {
        try {
          await navigator.clipboard.writeText(activeUrl);
          copy.textContent = 'Copied';
          setTimeout(() => { copy.textContent = 'Copy'; }, 1500);
        } catch {
          input.select();
        }
      });
      const revoke = el('button', {
        id: 'revokeShortLink',
        type: 'button',
        className: 'text-btn danger',
        textContent: busy ? 'Working…' : 'Revoke',
        disabled: busy,
      });
      revoke.addEventListener('click', async () => {
        shortLinkState = { busy: true, error: '' };
        renderShare();
        const epoch = getEpoch(), owner = getAccountId(), id = getArt().id;
        try {
          await manageRequest(managePath(`short-link?mode=${mode}`), { method: 'DELETE' });
          if (!stillCurrent(epoch, owner) || getArt()?.id !== id) return;
          shortLinks = { ...shortLinks, [mode]: null };
          shortLinkState = { busy: false, error: '' };
          notice('Short link revoked.');
        } catch (e) {
          if (!stillCurrent(epoch, owner) || getArt()?.id !== id) return;
          shortLinkState = { busy: false, error: `Could not revoke short link: ${e.message}` };
        }
        renderShare();
      });
      wrap.append(
        el('div', { className: 'short-link-row' },
          el('span', { className: 'hint', textContent: `Short ${mode} link` }),
          input,
          copy,
          revoke),
      );
    }
    if (shortLinkState.error) wrap.append(el('p', { className: 'clean-note danger', textContent: shortLinkState.error }));
    return wrap;
  }

  function moreLinksDisclosure(rows, summaryLabel) {
    if (!rows.length) return null;
    const details = el('details', { className: 'more-links', open: moreLinksOpen },
      el('summary', {}, chevronSvg(), document.createTextNode(summaryLabel)),
      el('div', { className: 'more-links-body' }, ...rows));
    details.addEventListener('toggle', () => { moreLinksOpen = details.open; });
    return details;
  }

  // ── People: named access ──

  async function loadPeople(refetch = false) {
    if (!shareAuthority().canManage) return false;
    if (peopleLoading) return false;
    if (peopleLoaded && !refetch) { renderPeople(); return true; }
    peopleLoading = true;
    $('peopleError').hidden = true;
    $('peopleStatus').textContent = peopleSaving ? 'Saving access…' : 'Loading people…';
    const epoch = getEpoch(), owner = getAccountId();
    let ok = false;
    try {
      // People are account data: confirm the cookie still owns this page first.
      if (!(await confirmAccount({ fresh: true }))) throw new Error('Sign in to see who has access.');
      if (!stillCurrent(epoch, owner)) return false; // a newer identity owns this panel now
      const next = await manageRequest(managePath('sharing'));
      if (!stillCurrent(epoch, owner)) return false;
      people = next;
      peopleLoaded = true;
      peopleError = '';
      ok = true;
    } catch (err) {
      if (!stillCurrent(epoch, owner)) return false;
      peopleError = err.message;
    } finally {
      peopleLoading = false;
      $('peopleStatus').textContent = peopleSaving ? 'Saving access…' : '';
      renderPeople();
    }
    return ok;
  }

  /** The row state a confirmed grant change implies, shown before the refresh. */
  function applyGrant(userId, permission) {
    const user = people.users.find(u => u.id === userId) ?? people.grants.find(g => g.userId === userId);
    const grant = { userId, permission, ...(user?.email ? { email: user.email } : {}), ...(user?.name ? { name: user.name } : {}), ...(user?.status ? { status: user.status } : {}) };
    people = {
      ...people,
      grants: permission ? [...people.grants.filter(g => g.userId !== userId), grant] : people.grants.filter(g => g.userId !== userId),
    };
    peopleLoaded = true;
  }

  async function saveGrant(userId, permission, control) {
    if (peopleLoading || peopleSaving || !shareAuthority().canManage) return;
    peopleSaving = true;
    peopleError = '';
    control.disabled = true;
    $('peopleStatus').textContent = permission ? 'Saving access…' : 'Removing access…';
    const epoch = getEpoch(), owner = getAccountId();
    renderPeople();
    try {
      await manageRequest(managePath('sharing'), { method: 'PUT', body: { userId, permission } });
      if (!stillCurrent(epoch, owner)) return; // a newer identity owns this panel now
      applyGrant(userId, permission);
      renderPeople();
      const refreshed = await loadPeople(true);
      if (!stillCurrent(epoch, owner)) return;
      $('peopleStatus').textContent = refreshed
        ? (permission ? 'Access saved.' : 'Access removed. Any capability link they hold keeps working.')
        : 'Saved. The list could not be refreshed; reopen Share to reload it.';
      notice(permission ? 'Named access saved.' : 'Named access removed.');
    } catch (err) {
      if (!stillCurrent(epoch, owner)) return;
      peopleError = err.message;
      $('peopleStatus').textContent = '';
    } finally {
      peopleSaving = false;
      renderPeople();
    }
  }

  function renderPeople() {
    syncShareTabs();
    if (!shareAuthority().canManage) return;
    const busy = peopleLoading || peopleSaving;
    $('peopleError').textContent = peopleError;
    $('peopleError').hidden = !peopleError;
    const byId = new Map(people.users.map(u => [u.id, u]));
    $('peopleList').replaceChildren(...people.grants.map(grant => {
      const user = byId.get(grant.userId) ?? grant;
      const permission = el('select', { className: 'permission', 'aria-label': `Permission for ${personName(user)}` }, el('option', { value: 'read', textContent: 'Can view' }), el('option', { value: 'write', textContent: 'Can edit' }));
      permission.value = grant.permission;
      permission.disabled = busy;
      permission.addEventListener('change', () => saveGrant(grant.userId, permission.value, permission));
      const remove = el('button', { type: 'button', className: 'remove', textContent: 'Remove', disabled: busy });
      remove.setAttribute('aria-label', `Remove access for ${personName(user)}`);
      remove.addEventListener('click', () => saveGrant(grant.userId, null, remove));
      return el('div', { className: 'person-row' },
        el('span', { className: 'person-name' }, el('strong', { textContent: personName(user) }), el('small', { textContent: [user.email && user.email !== personName(user) ? user.email : '', user.status === 'invited' ? 'Invited — waiting for sign-in' : user.status === 'disabled' ? 'Suspended' : ''].filter(Boolean).join(' · ') })),
        permission, remove);
    }));
    if (!people.grants.length) $('peopleList').append(el('p', { className: 'hint', textContent: 'No one else has named access yet.' }));

    // Only people who could actually be granted access, from the same endpoint.
    const granted = new Set(people.grants.map(g => g.userId));
    $('peoplePick').replaceChildren(el('option', { value: '', textContent: 'Choose a person…' }),
      ...people.users.filter(u => !granted.has(u.id)).map(u => el('option', { value: u.id, textContent: personName(u) + (u.status === 'invited' ? ' — Invited' : '') })));
    const eligible = people.users.some(u => !granted.has(u.id));
    $('peopleForm').hidden = !eligible;
    $('peoplePick').disabled = busy;
    $('peoplePermission').disabled = busy;
    $('peopleForm').querySelector('[type=submit]').disabled = busy;
  }

  $('peopleForm').addEventListener('submit', async e => {
    e.preventDefault();
    if (peopleLoading || peopleSaving || !shareAuthority().canManage) return;
    const userId = $('peoplePick').value;
    if (!userId) { peopleError = 'Choose a person to add.'; renderPeople(); return; }
    await saveGrant(userId, $('peoplePermission').value, $('peopleForm').querySelector('[type=submit]'));
    $('peoplePick').value = '';
  });

  // ── Public snapshots ──

  async function publicationRequest(path, { method = 'GET', body } = {}) {
    // Snapshots belong to a signed-in account. The cookie decides, exactly as it
    // does for sharing; a capability token in the link grants nothing here. A
    // write revalidates the account, so a stale page publishes nothing.
    if (method !== 'GET' && !(await managementAuthorization())) {
      throw new Error('Sign in to manage public snapshots.');
    }
    const headers = body === undefined ? {} : { 'Content-Type': 'application/json' };
    const response = await fetch(path, {
      method, headers, credentials: 'same-origin', cache: 'no-store',
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!response.ok) {
      const detail = await response.json().catch(() => null);
      throw new Error(typeof detail?.error === 'string' ? detail.error : `Publication request failed (HTTP ${response.status}).`);
    }
    return response.status === 204 ? null : response.json();
  }

  function publicationStatus(message, error = false) {
    $('publicationStatus').textContent = message;
    $('publicationStatus').className = error ? 'hint danger' : 'hint';
  }

  function renderPublications() {
    $('publicationList').replaceChildren(...publications.map(publication => {
      const label = `Version ${shortId(publication.checkin)}`;
      const hint = `${publication.status} · ${new Date(publication.createdAt).toLocaleDateString()}`;
      const live = publication.status === 'live' && typeof publication.url === 'string' && publication.url;
      const row = live ? shareRow(`public-${publication.id}`, label, hint, publication.url)
        : el('div', { className: 'share-row' }, el('strong', { textContent: label }), el('span', { className: 'hint', textContent: hint }));
      const actions = el('div', { className: 'publication-actions' });
      if (live) actions.append(el('a', { textContent: 'Open', href: publication.url, target: '_blank', rel: 'noopener noreferrer' }));
      const remove = el('button', { type: 'button', className: 'danger', textContent: 'Unpublish', disabled: publicationBusy });
      remove.addEventListener('click', async () => {
        if (publicationBusy || !shareAuthority().canManage) return;
        const ok = await confirmDialog({
          title: 'Unpublish public snapshot',
          body: `Unpublish snapshot ${shortId(publication.checkin)}? Its public link will stop working. The private artifact and history will not change. Copies already downloaded cannot be recalled.`,
          confirmLabel: 'Unpublish',
          danger: true,
        });
        if (!ok) return;
        publicationBusy = true;
        renderShare();
        renderPublications();
        publicationStatus('Unpublishing public snapshot…');
        const epoch = getEpoch(), owner = getAccountId();
        try {
          await publicationRequest(`/api/publications/${encodeURIComponent(publication.id)}`, { method: 'DELETE' });
          if (!stillCurrent(epoch, owner)) return;
          publications = publications.filter(item => item.id !== publication.id);
          publicationStatus('Public snapshot unpublished. The private artifact is unchanged.');
        } catch (e) {
          if (!stillCurrent(epoch, owner)) return;
          publicationStatus(e.message, true);
        }
        finally { publicationBusy = false; renderShare(); renderPublications(); }
      });
      actions.append(remove);
      row.append(actions);
      return row;
    }));
    if (!publications.length) $('publicationList').append(el('p', { className: 'hint', textContent: publicationLoading ? 'Loading snapshots…' : 'No published snapshots.' }));
    $('publicationMore').hidden = !publicationCursor;
    $('publicationMore').disabled = publicationLoading || publicationBusy;
    syncShareTabs();
  }

  async function loadPublications(append = false) {
    if (!shareAuthority().canManage || publicationLoading) return;
    publicationLoading = true;
    const epoch = getEpoch(), owner = getAccountId();
    renderPublications();
    try {
      const query = new URLSearchParams({ artifactId: getArt().id });
      if (append && publicationCursor) query.set('cursor', publicationCursor);
      const result = await publicationRequest(`/api/publications?${query}`);
      // A late answer lists whoever owned the cookie when it was sent.
      if (!stillCurrent(epoch, owner)) return;
      publications = append ? [...publications, ...result.publications] : result.publications;
      publicationCursor = result.nextCursor || '';
    } catch (e) {
      if (!stillCurrent(epoch, owner)) return;
      publicationStatus(e.message, true);
    }
    finally { publicationLoading = false; renderPublications(); }
  }

  $('publicationMore').addEventListener('click', () => loadPublications(true));
  $('publishPublic').addEventListener('click', async () => {
    if (publicationBusy || !shareAuthority().canManage) return;
    const at = getShown().checkin;
    if (!(await confirmDialog({
      title: `Publish version ${shortId(at)} publicly?`,
      body: 'Every file in this version, including images, scripts, and supporting files, will be available to anyone without signing in. Other versions, comments, and private page data are not included.',
      confirmLabel: 'Publish snapshot',
      danger: false,
    }))) return;
    publicationBusy = true;
    renderShare();
    renderPublications();
    publicationStatus('Preparing standalone snapshot…');
    const epoch = getEpoch(), owner = getAccountId(), art = getArt();
    try {
      const bundle = await art.bundle(at);
      if (bundle.checkin !== at) throw new Error('The selected version could not be loaded exactly. Please reload and try again.');
      const documents = await preparePublication(art, bundle);
      if (!stillCurrent(epoch, owner)) return;
      publicationStatus('Publishing public snapshot…');
      const publication = await publicationRequest(`${art.base}/publications`, { method: 'POST', body: { at, documents } });
      if (!stillCurrent(epoch, owner)) return;
      publications = [publication, ...publications.filter(item => item.id !== publication.id)];
      publicationStatus(publication.status === 'live' && publication.url
        ? 'Published. Copy or open the public link below.' : `Snapshot status: ${publication.status}. Reopen Share to refresh.`);
    } catch (e) {
      if (!stillCurrent(epoch, owner)) return;
      publicationStatus(e.message, true);
    }
    finally { publicationBusy = false; renderShare(); renderPublications(); }
  });

  function renderShare() {
    const auth = shareAuthority();
    const info = getInfo(), link = getLink(), shown = getShown(), art = getArt();
    getGuestUI()?.render();
    const shareNote = $('shareAuthorityNote');
    if (shareNote) {
      let text = '';
      if (auth.canManage) text = `Your access: ${auth.authorityLabel || 'Owner'} (can edit and manage).`;
      else if (auth.editAuthority === 'named-editor') text = 'Your access: Named editor (can edit; sharing and management belong to the owner).';
      else if (auth.editAuthority === 'edit-link') text = 'Your access: Edit link (can edit content and manage links).';
      else if (info?.authority === 'named-reader') text = 'Your access: Named viewer (view only).';
      shareNote.textContent = text;
      shareNote.hidden = !text;
    }
    $('publishPublic').disabled = publicationBusy;
    $('publishPublic').textContent = publicationBusy ? 'Working…' : `Publish version ${shortId(shown.checkin)}`;
    if (auth.canManage) {
      $('libraryLinkSlot').replaceChildren(shareRow('libraryLink', 'Sign-in link',
        'Only the owner, instance owner, and people with named access can open this link after signing in.',
        location.origin + location.pathname));
      renderPeople();
      renderPublications();
    } else {
      $('libraryLinkSlot').replaceChildren();
      syncShareTabs();
    }

    const primary = [];
    if (!link.token && !auth.canManage) {
      primary.push(shareRow('libraryLink', 'Sign-in link',
        'Only the owner, instance owner, and people with named access can open this link after signing in.',
        location.origin + location.pathname));
    }
    if (auth.readToken) {
      primary.push(readLinkRow(auth.readToken, auth.canWrite, auth.cleanToken));
    }

    const more = [];
    if (auth.canWrite && auth.commentToken) more.push(commentLinkRow(auth.commentToken));
    if (auth.editToken) {
      more.push(editLinkRow(auth.editToken));
      const clone = `fossil clone ${location.origin.replace('://', `://editor:${auth.editToken}@`)}/r/${art.id}`;
      more.push(shareRow('cloneCmd', 'Clone with Fossil', 'The whole history, to edit locally and push back.', clone, { secret: true }));
    } else {
      if (auth.canEditLink) more.push(generateEditLinkRow());
      if (link.token && info.role === 'read') {
        const clone = `fossil clone ${location.origin.replace('://', `://viewer:${link.token}@`)}/r/${art.id}`;
        more.push(shareRow('cloneCmd', 'Clone with Fossil', 'The whole history, read-only.', clone));
      }
    }

    const moreNames = [];
    if (auth.canWrite && auth.commentToken) moreNames.push('Comment');
    if (auth.canEditLink) moreNames.push('Edit');
    if (auth.editToken || auth.canEditLink || (link.token && info.role === 'read')) moreNames.push('Fossil');
    const summaryLabel = moreNames.length ? `More links (${moreNames.join(', ')})` : 'More links';

    $('shareRows').replaceChildren(...[
      ...primary,
      moreLinksDisclosure(more, summaryLabel),
    ].filter(Boolean));
    $('shareFoot').textContent = (auth.readToken || link.token)
      ? (info.expiresAt ? `Expires ${new Date(info.expiresAt).toLocaleDateString(undefined, { dateStyle: 'medium' })}` : 'Does not expire')
      : 'This link does not grant access on its own.';
  }

  function resetAccount() {
    people = { grants: [], users: [], ownerId: '' };
    peopleLoaded = false;
    $('peopleForm').reset();
    publications = [];
    publicationCursor = '';
    shortLinks = { read: null, clean: null };
    shortLinksLoaded = false;
    shortLinkState = { busy: false, error: '' };
    shareTab = 'links';
    cleanModeChecked = false;
    $('shareTabs').hidden = true;
    $('peopleSection').hidden = true;
    $('publicationSection').hidden = true;
    $('libraryLinkSlot').replaceChildren();
    $('peopleList').replaceChildren();
  }

  function hasUnsavedPeople() {
    if (peopleLoaded || !$('peopleForm').hidden) {
      if ($('peoplePick').value) return true;
      if ([...document.querySelectorAll('#peopleList select')].some(s => s.dataset.dirty === 'true')) return true;
    }
    return false;
  }

  function setGuestCount(count) {
    guestCount = count;
    syncShareTabs();
  }

  return {
    renderShare, syncShareTabs, loadPeople, renderPeople, loadPublications,
    renderPublications, loadShortLinks, resetAccount, hasUnsavedPeople, setGuestCount,
  };
}
