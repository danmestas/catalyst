/**
 * Library sidebar inside the viewer: recent artifacts for signed-in accounts,
 * responsive drawer/dock behavior, and strict per-account cache isolation.
 */

import { $, ago, el } from './dom.js';

const RECENT_LIMIT = 8;
const COLLECTION_LIMIT = 20;
const LIBRARY_CACHE_MS = 30_000;

export function createSidebarController({
  getArt, getInfo, getEpoch, getAccountId, setAccountId, stillCurrent, confirmAccount,
  forgetAccount, loadAccountInfo, paintSignin, outgoingGuard, placeInspector,
}) {
  let libraryCache = { at: 0, items: null, error: '', accountId: null };
  let collectionCache = { at: 0, collection: '', items: null, error: '', accountId: null };
  let navOpen = false;
  let sidebarUnavailable = false;

  function setNav(open, restore = false) {
    navOpen = open && !sidebarUnavailable;
    $('librarySidebar').hidden = sidebarUnavailable ? true : !navOpen;
    $('navScrim').hidden = !navOpen;
    $('navBtn').setAttribute('aria-expanded', String(navOpen));
    if (!navOpen && restore) $('navBtn').focus({ preventScroll: true });
  }

  function renderRecent() {
    const { items, error } = libraryCache;
    const list = $('recentList');
    if (error) {
      $('recentStatus').textContent = `Recent artifacts could not load: ${error}`;
      list.replaceChildren();
      return;
    }
    if (!items) { $('recentStatus').textContent = 'Loading recent artifacts…'; return; }
    $('recentStatus').textContent = items.length ? '' : 'No artifacts yet.';
    const art = getArt();
    list.replaceChildren(...items.map(item => {
      const link = el('a', { className: 'recent-item', href: item.viewerUrl },
        el('strong', { textContent: item.title || 'Untitled' }),
        el('small', { textContent: [item.ownerName, item.updatedAt ? ago(item.updatedAt) : ''].filter(Boolean).join(' · ') }));
      if (item.id === art?.id) link.setAttribute('aria-current', 'page');
      link.addEventListener('click', e => outgoingGuard(e));
      return link;
    }));
  }

  function renderTopics() {
    const block = $('topicsBlock');
    if (!block) return;
    const topics = Array.isArray(getInfo()?.topics) ? getInfo().topics : [];
    if (sidebarUnavailable || !topics.length) {
      block.hidden = true;
      $('topicsList').replaceChildren();
      return;
    }
    block.hidden = false;
    $('topicsList').replaceChildren(...topics.map(topic => {
      const link = el('a', {
        className: 'viewer-topic-chip',
        href: `/?topic=${encodeURIComponent(topic)}`,
        textContent: `#${topic}`,
      });
      link.addEventListener('click', e => outgoingGuard(e));
      return link;
    }));
  }

  function renderCollection() {
    renderTopics();
    const block = $('collectionBlock');
    if (!block) return;
    const collection = getInfo()?.collection || '';
    if (sidebarUnavailable || !collection) {
      block.hidden = true;
      $('collectionList').replaceChildren();
      $('collectionStatus').textContent = '';
      return;
    }
    block.hidden = false;
    $('collectionHeading').textContent = `In ${collection}`;
    $('collectionHeading').title = `In ${collection}`;
    const list = $('collectionList');
    if (collectionCache.collection !== collection || collectionCache.accountId !== getAccountId()) {
      $('collectionStatus').textContent = 'Loading collection…';
      list.replaceChildren();
      return;
    }
    const { items, error } = collectionCache;
    if (error) {
      $('collectionStatus').textContent = `Collection could not load: ${error}`;
      list.replaceChildren();
      return;
    }
    if (!items) {
      $('collectionStatus').textContent = 'Loading collection…';
      return;
    }
    $('collectionStatus').textContent = items.length <= 1 ? 'No other artifacts in this collection yet.' : '';
    const art = getArt();
    list.replaceChildren(...items.map(item => {
      const link = el('a', { className: 'recent-item', href: item.viewerUrl },
        el('strong', { textContent: item.title || 'Untitled' }),
        el('small', { textContent: [item.ownerName, item.updatedAt ? ago(item.updatedAt) : ''].filter(Boolean).join(' · ') }));
      if (item.id === art?.id) link.setAttribute('aria-current', 'page');
      link.addEventListener('click', e => outgoingGuard(e));
      return link;
    }));
  }

  async function loadCollection(force = false) {
    const collection = getInfo()?.collection || '';
    if (sidebarUnavailable || !collection) return renderCollection();
    const accountId = getAccountId();
    if (!accountId) return renderCollection();
    if (collectionCache.accountId !== accountId || collectionCache.collection !== collection) {
      collectionCache = { at: 0, collection, items: null, error: '', accountId };
    }
    if (!force && collectionCache.items && Date.now() - collectionCache.at < LIBRARY_CACHE_MS) return renderCollection();
    if (!force && !navOpen) { renderCollection(); return; }
    const epoch = getEpoch(), owner = accountId;
    try {
      const params = new URLSearchParams({ collection, sort: 'recent', limit: String(COLLECTION_LIMIT) });
      const response = await fetch(`/api/library?${params}`, { credentials: 'same-origin', cache: 'no-store' });
      if (!stillCurrent(epoch, owner) || (getInfo()?.collection || '') !== collection) return;
      if (response.status === 401) {
        const previous = getAccountId();
        setAccountId('');
        forgetAccount(previous);
        collectionCache = { at: Date.now(), collection: '', items: [], error: '', accountId: '' };
        return;
      }
      if (!response.ok) throw new Error(`Collection request failed (HTTP ${response.status}).`);
      const data = await response.json();
      if (!stillCurrent(epoch, owner) || (getInfo()?.collection || '') !== collection) return;
      collectionCache = { at: Date.now(), collection, items: (data.artifacts ?? []).slice(0, COLLECTION_LIMIT), error: '', accountId: owner };
    } catch (err) {
      if (!stillCurrent(epoch, owner)) return;
      collectionCache = { ...collectionCache, at: Date.now(), error: err.message };
    }
    renderCollection();
  }

  async function loadLibrary(force = false) {
    if (sidebarUnavailable) return renderRecent();
    const accountId = getAccountId();
    // The cache belongs to one account; another identity never reads it.
    if (libraryCache.accountId !== accountId) libraryCache = { at: 0, items: null, error: '', accountId };
    if (!force && libraryCache.items && Date.now() - libraryCache.at < LIBRARY_CACHE_MS) return renderRecent();
    if (!force && !navOpen) { renderRecent(); return; }
    const epoch = getEpoch(), owner = accountId;
    try {
      const response = await fetch('/api/library?sort=recent&limit=' + RECENT_LIMIT, { credentials: 'same-origin', cache: 'no-store' });
      // A late answer belongs to whoever the cookie was when it was sent. If the
      // identity moved, this is another account's inventory (or a stale 401);
      // writing either would be wrong.
      if (!stillCurrent(epoch, owner)) return;
      if (response.status === 401) {
        // Signed out: there is no inventory to show, only the routes that ask for sign-in.
        const previous = getAccountId();
        setAccountId('');
        forgetAccount(previous);
        libraryCache = { at: Date.now(), items: [], error: '', accountId: '' };
        return;
      }
      if (!response.ok) throw new Error(`Library request failed (HTTP ${response.status}).`);
      const data = await response.json();
      if (!stillCurrent(epoch, owner)) return;
      libraryCache = { at: Date.now(), items: (data.artifacts ?? []).slice(0, RECENT_LIMIT), error: '', accountId: owner };
    } catch (err) {
      if (!stillCurrent(epoch, owner)) return;
      libraryCache = { ...libraryCache, at: Date.now(), error: err.message };
    }
    renderRecent();
  }

  /** A confirmed account gets the library toggle and, wide, the docked sidebar. */
  function showAccountChrome() {
    sidebarUnavailable = false;
    $('navBtn').hidden = false;
    paintSignin();
    if (matchMedia('(min-width: 1051px)').matches) setNav(true);
  }

  async function startSidebar() {
    try {
      const id = await confirmAccount({ fresh: true });
      if (!id) {
        // Anonymous capability readers: no inventory, only the library routes that
        // ask them to sign in. No toggle appears for a sidebar they cannot have.
        sidebarUnavailable = true;
        setNav(false);
        return;
      }
      showAccountChrome();
      await Promise.all([loadLibrary(), loadCollection(), loadAccountInfo()]);
    } catch {
      // Offline or no accounts on this instance: the artifact itself still works.
      sidebarUnavailable = true;
      setNav(false);
    }
  }

  function onRevalidate() {
    if (sidebarUnavailable) { showAccountChrome(); loadLibrary(); loadCollection(); }
    else if (navOpen) { loadLibrary(); loadCollection(); }
  }

  function resetAccount() {
    libraryCache = { at: 0, items: null, error: '', accountId: null };
    collectionCache = { at: 0, collection: '', items: null, error: '', accountId: null };
    sidebarUnavailable = true;
    setNav(false);
    $('navBtn').hidden = true;
    $('recentList').replaceChildren();
    $('recentStatus').textContent = '';
    if ($('collectionBlock')) {
      $('collectionBlock').hidden = true;
      $('collectionList').replaceChildren();
      $('collectionStatus').textContent = '';
    }
    if ($('topicsBlock')) {
      $('topicsBlock').hidden = true;
      $('topicsList').replaceChildren();
    }
  }

  $('navBtn').addEventListener('click', e => {
    e.stopPropagation();
    setNav(!navOpen);
    if (navOpen) { loadLibrary(); loadCollection(); }
  });
  $('navScrim').addEventListener('click', () => setNav(false, true));
  $('librarySidebar').addEventListener('click', e => e.stopPropagation());
  for (const link of [$('navAll'), $('navFind'), $('navStarred'), $('navShared')]) {
    link.addEventListener('click', e => outgoingGuard(e));
  }
  addEventListener('resize', () => {
    if (sidebarUnavailable) return;
    if (matchMedia('(min-width: 1051px)').matches && !navOpen) setNav(true);
    if (matchMedia('(max-width: 1050px)').matches && navOpen) setNav(false);
    placeInspector();
  });

  return { setNav, renderRecent, loadLibrary, loadCollection, startSidebar, showAccountChrome, onRevalidate, resetAccount };
}
