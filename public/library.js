import { iconSvg, resolveIcon } from './icons.js';
import { safeReturnTo } from './auth-return.js';
import { collectionColorIndex } from './organization.js';
import { PAGE_SIZES, readPaging, readLayout, pageRange, pageNumbers, pageForSize, validJump, listContext, resetPage, restoreListPage } from './library-paging.js';
import {
  snippetParts, snippetPath, matchReason, termsNote, statusNote, coverageNote,
  readSort, readSortState, sortAfterQuery, urlSort, expiryLabel, expirySoon,
} from './library-search.js';
import {
  $, button, dateText, dateTimeText, empty, exactDateText, initials,
  message, node, relativeDate, timeZoneName,
} from './library/dom.js';
import { createSearchIndexBackfill } from './library/backfill.js';
import { createAdminViews } from './library/admin.js';
import { createLibraryModals } from './library/modals.js';

const BATCH = 12;          // artifacts and publications load this many at a time: divides evenly at 4, 3 and 2 columns
const EVENT_BATCH = 25;
const LOGIN_MINUTES = 60;  // how long a sign-in link works; the server's LOGIN_TTL says the same
const LIBRARY_VIEWS = ['all', 'mine', 'shared', 'starred', 'archived', 'bin'];
const SCOPE_VIEWS = ['all', 'mine', 'shared'];
const LIBRARY_NAV_VIEWS = [...SCOPE_VIEWS, 'starred', 'archived', 'bin'];
const ADMIN_VIEWS = ['admin', 'people', 'activity'];
const VIEWS = {
  all: ['Your artifacts', 'A place for your work, and the work shared with you.'],
  mine: ['Created by me', 'The pages, tools, and ideas you have published.'],
  shared: ['Shared with me', 'Work that other people have shared directly with you.'],
  starred: ['Starred artifacts', 'A personal shelf for the work you want to come back to.'],
  archived: ['Archived artifacts', 'Find archived work. Creators and the instance owner can restore it from the artifact menu.'],
  bin: ['Recycle bin', 'Deleted and expired artifacts stay here for 30 days with their links closed. Restore one to bring it back as it was.'],
  admin: ['Every artifact', 'The complete inventory across every account, including private and archived work.'],
  people: ['People & invitations', 'Invite people to create their own library. Membership allows sign-in, not access to anyone’s artifacts.'],
  activity: ['Activity', 'Who changed artifacts, access and accounts, including automatic expiration.'],
  credentials: ['API credentials', 'Publish from the CLI using a credential tied to your account.'],
  publications: ['Published links', 'Manage public copies of exact artifact versions, separately from your private library.'],
};
const KIND_LABELS = { all: 'Everything', artifacts: 'Artifacts', people: 'People', credentials: 'Credentials', 'sign-ins': 'Sign-ins' };
let user = null;
let people = [];
let loadSequence = 0;
let nextCursor = null;   // where the next batch of the current list starts, or null at the end
let shownCount = 0;
let toastTimer;
let searchTimer;
let loginToken = '';
// 'form' | 'sent' | 'expired'; a captured link shows the verify step instead.
let loginState = 'form';
let sentEmail = '';
let loginChallenge = '';  // 64-hex, generated before the request so the emailed code can be used here
let loginReturnIsArtifact = false;  // copy only; the server stores and returns the real destination
let resendTimer;
let activityEvents = [];
let recentItems = [];   // Real artifacts from the authorized recent query, memory only.
let recentRequest = 0;
let quarryOrigin = '';
let libraryCollections = [];
let libraryTopics = [];
let selectedIds = new Set();
let visibleManageableIds = [];
let lastSelectedIndex = -1;
let accountId = null;   // The signed-in account these in-memory caches belong to.
let accountRole = null;
let accountEpoch = 0;   // Invalidates completions from an earlier identity, even A → out → A.
let preferences = {};
try { preferences = JSON.parse(localStorage.getItem('artifact-library-preferences') || '{}') || {}; } catch { /* Optional per-browser preferences. */ }
let layout = preferences.layout === 'grid' ? 'grid' : 'list';
let confirmedPage = null;
let lastListPage = null;
let pageFocus = null;
// Numbered List pages and accumulated Grid batches have separate URL state.
function readState() {
  const p = new URLSearchParams(location.search);
  const n = Number.parseInt(p.get('n') || '', 10);
  const view = Object.hasOwn(VIEWS, p.get('view')) ? p.get('view') : 'all';
  if (LIBRARY_VIEWS.includes(view)) layout = readLayout(p, preferences.layout);
  const batch = view === 'activity' ? EVENT_BATCH : BATCH;
  const rawTopics = p.getAll('topic').flatMap(v => v.split(',')).map(v => v.trim().replace(/^#/, '').toLowerCase()).filter(v => /^[a-z0-9][a-z0-9._-]{0,39}$/.test(v));
  const topics = [...new Set(rawTopics)].slice(0, 12).sort();
  const collection = (p.get('collection') || '').trim().slice(0, 60);
  const project = (p.get('project') || '').trim().slice(0, 200);
  return {
    ...readPaging(p),
    view, q: (p.get('q') || '').slice(0, 300), ownerId: view === 'admin' ? p.get('ownerId') || '' : '',
    collection: (LIBRARY_VIEWS.includes(view) || view === 'admin') && view !== 'bin' ? collection : '',
    topics: (LIBRARY_VIEWS.includes(view) || view === 'admin') && view !== 'bin' ? topics : [],
    project: (LIBRARY_VIEWS.includes(view) || view === 'admin') && view !== 'bin' ? project : '',
    status: view === 'admin' && ['all', 'active', 'archived'].includes(p.get('status')) ? p.get('status') : 'all',
    expiry: view === 'admin' && p.get('expiry') === 'soon' ? 'soon' : 'all',
    kind: view === 'activity' && Object.hasOwn(KIND_LABELS, p.get('kind')) ? p.get('kind') : 'all',
    n: Number.isSafeInteger(n) && n > batch ? Math.min(n, 480) : batch,
    // Relevance is a library/inventory ordering; every other view keeps its own.
    sort: LIBRARY_VIEWS.includes(view) || view === 'admin' ? readSort(p, true) : 'recent',
  };
}
// The sort and whether the reader chose it, for the current URL and view.
// The chosen flag is what keeps a default recent from being mistaken for a
// choice when a first query would otherwise switch to relevance.
function currentSortState() {
  const view = state.view;
  const sortable = LIBRARY_VIEWS.includes(view) || view === 'admin';
  const deck = readSortState(new URLSearchParams(location.search), sortable);
  return sortable ? deck : { sort: 'recent', chosen: false };
}
let state = readState();
// A recent or name order the reader picked is kept when a query starts or is
// cleared; the default that merely accompanied the previous query is not.
let sortChosen = currentSortState().chosen;

// A mail scanner must never consume a link. Keep its token only in this page's
// memory and remove the fragment before making any network request.
function captureLoginLink() {
  if (location.pathname !== '/login' || !location.hash) return false;
  loginToken = new URLSearchParams(location.hash.slice(1)).get('token') || '';
  history.replaceState(null, '', location.pathname + location.search);
  return true;
}
captureLoginLink();
// Opening a fresh mail link in a tab already at /login changes only the hash;
// it does not reload this module. Still remove it immediately and require consent.
window.addEventListener('hashchange', () => {
  if (captureLoginLink()) { message('login-feedback'); showLogin(); }
});

function notify(text) {
  message('toast', text);
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { $('toast').hidden = true; }, 5000);
}
function savePreferences() {
  try {
    const saved = JSON.parse(localStorage.getItem('artifact-library-preferences') || '{}') || {};
    localStorage.setItem('artifact-library-preferences', JSON.stringify({ ...saved, layout }));
  } catch { /* Storage can be disabled. */ }
}

function staleAccountRequest() { return new DOMException('Account changed while the request was in flight.', 'AbortError'); }
async function api(path, { method = 'GET', body } = {}) {
  const epoch = accountEpoch;
  let response;
  try {
    response = await fetch(path, {
      method, credentials: 'same-origin', cache: 'no-store',
      headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch (err) {
    if (epoch !== accountEpoch) throw staleAccountRequest();
    throw err;
  }
  const data = response.status === 204 ? null : await response.json().catch(() => null);
  // Drain the response, but never let an old success or 401 affect a newer
  // account. Callers that cache data also check again after their await.
  if (epoch !== accountEpoch) throw staleAccountRequest();
  if (!response.ok) {
    if (response.status === 401 && user) {
      rememberLibraryNavigation();
      user = null;
      adoptAccount(null);
      closeDialog();
      loginState = 'form';
      rememberLoginReturn();
      showLogin();
      message('login-feedback', 'Your session has ended. Sign in again to continue.');
    }
    const err = new Error(data?.error || `Request failed (HTTP ${response.status}). Try again.`);
    err.status = response.status; err.body = data;
    throw err;
  }
  return data;
}
// Where to go after signing in: the library page sign-in interrupted, if any.
// A page opened at /login?returnTo=… carries its own destination instead.
function rememberLoginReturn() {
  if (user) rememberLibraryNavigation();
  try { if (location.pathname !== '/login' && location.search) sessionStorage.setItem('artifact-login-return', location.search); } catch { /* optional */ }
}
function takeLoginReturn() {
  try {
    const back = sessionStorage.getItem('artifact-login-return') || '';
    sessionStorage.removeItem('artifact-login-return');
    return /^\?[^#]*$/.test(back) && back.length <= 2048 ? back : '';
  } catch { return ''; }
}
// In-memory lists belong to one signed-in account. A new identity, a sign-out
// or an expired session must not inherit the previous person's titles, people
// list or activity. Recent artifacts are never written to storage.
function resetAccountCaches() {
  ++accountEpoch;
  clearTimeout(toastTimer);
  message('toast');
  closeDialog();
  clearPreviews();
  people = [];
  activityEvents = [];
  adminViews.reset();
  recentItems = [];
  recentLoaded = false;
  libraryCollections = [];
  libraryTopics = [];
  selectedIds.clear();
  visibleManageableIds = [];
  lastSelectedIndex = -1;
  renderFacets();
  renderBulkBar();
  nextCursor = null;
  shownCount = 0;
  confirmedPage = null;
  lastListPage = null;
  pageFocus = null;
  restoreFocus = null;
  restoreScroll = null;
  renderPageControls();
  renderStatusCounts(null);
  setOptions($('owner-filter'), [], 'Every owner');
  $('result-status').textContent = '';
  $('shown').textContent = '';
  $('pagination').hidden = true;
  renderedView = null;
  ++loadSequence;
  $('content').replaceChildren();
  $('filter-chips').replaceChildren();
  $('clear-filters').hidden = true;
  $('filter-count').textContent = '';
  $('filter-count').hidden = true;
  renderCoverage(null);
  hideSearchIndexPanel();
  renderRecent();
}
// Messages are hints only. On tab return or an auth change, trust the server's
// cookie identity, never an identity sent by another tab. Keep old private rows
// and open dialogs out of view until the newest check has settled.
let identityCheck = 0;
let signinChannel;
function shieldLibrary() {
  if (user && !$('app').hidden) document.documentElement.setAttribute('data-checking-account', '');
}
async function checkLibraryIdentity({ shield = false } = {}) {
  if (!user || $('app').hidden) return;
  const check = ++identityCheck, epoch = accountEpoch;
  // A normal focus event can be the first half of a button click. Revalidate
  // silently there; an actual auth hint or a hidden/restored tab is shielded.
  if (shield) shieldLibrary();
  try {
    const response = await fetch('/api/session', { credentials: 'same-origin', cache: 'no-store', signal: AbortSignal.timeout(10000) });
    if (response.status === 401 || response.status === 403) {
      if (check !== identityCheck || epoch !== accountEpoch) return;
      user = null; adoptAccount(null); closeAccountMenu(); rememberLoginReturn(); loginState = 'form'; showLogin();
      return;
    }
    if (!response.ok) throw new Error('Account check failed');
    const { user: next } = await response.json();
    if (check !== identityCheck || epoch !== accountEpoch) return;
    if (next?.id === user?.id && next?.role === user?.role) return;
    user = next; adoptAccount(user); closeAccountMenu();
    if (user) await showApp();
    else { rememberLoginReturn(); loginState = 'form'; showLogin(); }
  } catch {
    if (check !== identityCheck || epoch !== accountEpoch) return;
    // Offline or transient timeout: unknown, not signed out. Keep the library open.
    message('toast', 'Could not verify your session — check your connection and try again.', 'error');
  } finally {
    if (check === identityCheck) document.documentElement.removeAttribute('data-checking-account');
  }
}
try {
  signinChannel = new BroadcastChannel('artifact-signin');
  signinChannel.onmessage = ({data}) => {
    if (data?.type === 'signed-in' || data?.type === 'signed-out') void checkLibraryIdentity({shield:true});
  };
} catch { /* Focus and restored tabs still recheck when broadcasts are unavailable. */ }
window.addEventListener('focus', () => { void checkLibraryIdentity(); });
window.addEventListener('pagehide', shieldLibrary);
window.addEventListener('pageshow', e => { if (e.persisted) void checkLibraryIdentity(); });
document.addEventListener('visibilitychange', () => {
  if (document.hidden) shieldLibrary(); else void checkLibraryIdentity();
});
function adoptAccount(nextUser) {
  const id = nextUser ? nextUser.id : null;
  const role = nextUser ? nextUser.role : null;
  if (id === accountId && role === accountRole) return;
  resetAccountCaches();
  accountId = id;
  accountRole = role;
}
// The sign-in screen shows on /login and over a library page whose session has
// ended. Either way the destination is a library location or one artifact, and
// the server stores it when the link or code is issued and returns it after a
// successful sign-in. Never a capability token: safeReturnTo drops those.
function loginDestination() {
  if (location.pathname === '/login') {
    return safeReturnTo(new URLSearchParams(location.search).get('returnTo') ?? '/');
  }
  return safeReturnTo(location.pathname + location.search);
}
const destinationIsArtifact = destination => destination.startsWith('/v/');
// The server keeps the code tied to a challenge this page generated, so a
// code emailed for another browser cannot be entered here.
function newChallenge() {
  return [...crypto.getRandomValues(new Uint8Array(32))].map(b => b.toString(16).padStart(2, '0')).join('');
}
function showLogin() {
  document.documentElement.setAttribute('data-system-appearance', '');
  clearPreviews();
  closeAccountMenu();
  $('boot').hidden = true;
  $('app').hidden = true;
  document.documentElement.removeAttribute('data-checking-account');
  $('login').hidden = false;
  loginReturnIsArtifact = destinationIsArtifact(loginDestination());
  const step = loginToken ? 'verify' : loginState;
  const form = step === 'form' || step === 'expired';
  $('login-form').hidden = !form;
  $('sent-panel').hidden = step !== 'sent';
  $('verify-panel').hidden = step !== 'verify';
  $('login-explain').hidden = !form;
  $('login-title').textContent = step === 'verify' ? 'Finish signing in' : step === 'sent' ? 'Check your inbox' : step === 'expired' ? 'This link has expired' : 'Sign in to Catalyst';
  $('login-description').textContent = step === 'verify' ? `You opened a one-time sign-in link for ${location.host}.`
    : step === 'expired' ? `Sign-in links work once and for ${LOGIN_MINUTES} minutes. Ask for a new one below.`
    : loginReturnIsArtifact ? 'Sign in to continue to this artifact. We’ll email you a one-time link or an 8-digit code. No password.'
    : 'We’ll email you a one-time link or an 8-digit code. No password.';
  $('login-description').hidden = step === 'sent';
  $('login-submit').textContent = step === 'expired' ? 'Email me a new link' : 'Email me a sign-in link';
  $('verify-button').textContent = loginReturnIsArtifact ? 'Continue to your artifact' : 'Continue to your library';
  if (step === 'expired' && !$('login-email').value) {
    try { $('login-email').value = sessionStorage.getItem('artifact-login-email') || ''; } catch { /* optional */ }
  }
  if (form) $('login-email').focus();
  else if (step === 'verify') $('verify-button').focus();
  else if (step === 'sent') $('login-code').focus();
}
// The wording never says whether the address belongs to an account.
async function requestLink(email) {
  // Generate the candidate, send it, and keep this page's state only once the
  // server accepted the request. A failed resend therefore leaves the existing
  // challenge (and its still-usable code) and the destination intact.
  const challenge = newChallenge();
  const returnTo = loginDestination();
  await api('/api/auth/request', { method: 'POST', body: { email, challenge, returnTo } });
  loginChallenge = challenge;
  sentEmail = email;
  loginState = 'sent';
  try { sessionStorage.setItem('artifact-login-email', email); } catch { /* optional */ }
  const back = loginReturnIsArtifact ? ' You’ll return to this artifact afterwards.' : '';
  $('sent-text').replaceChildren('If ', node('strong', { textContent: email }), ` belongs to an invited account, a sign-in link and an 8-digit code are on their way.${back} The link works once, for ${LOGIN_MINUTES} minutes; the code for 10 minutes.`);
  startResendCountdown();
  showLogin();
}
function startResendCountdown(seconds = 30) {
  const b = $('resend-link');
  let left = seconds;
  clearTimeout(resendTimer);
  const tick = () => {
    b.disabled = left > 0;
    b.textContent = left > 0 ? `Resend in 0:${String(left).padStart(2, '0')}` : 'Resend link and code';
    if (left-- > 0) resendTimer = setTimeout(tick, 1000);
  };
  tick();
}
function backToForm() {
  loginToken = '';
  loginState = 'form';
  clearTimeout(resendTimer);
  message('login-feedback');
  showLogin();
  $('login-email').focus();
}
function requestLinkError(err) {
  if (err && (err.status === 503 || err.status === 400) && err.message) return err.message;
  return 'The link could not be sent. Try again in a moment, or contact the person who invited you.';
}
$('login-form').addEventListener('submit', async e => {
  e.preventDefault();
  const b = e.submitter;
  b.disabled = true;
  message('login-feedback');
  try { await requestLink($('login-email').value.trim()); }
  catch (err) { message('login-feedback', requestLinkError(err), 'error'); }
  finally { b.disabled = false; }
});
$('resend-link').addEventListener('click', async () => {
  $('resend-link').disabled = true;
  message('login-feedback');
  try { await requestLink(sentEmail); }
  catch (err) { message('login-feedback', requestLinkError(err), 'error'); $('resend-link').disabled = false; }
});
$('sent-different-email').addEventListener('click', backToForm);
// The server stored the destination when it issued this link or code and
// returns it after success. Use it. A link issued before destinations were
// stored returns '/'; then the library page this sign-in interrupted is the
// best recovery, from the same-tab note rememberLoginReturn kept.
function finishSignin(data) {
  loginToken = '';
  loginChallenge = '';
  user = data.user;
  adoptAccount(user);
  const server = safeReturnTo(data.returnTo);
  const destination = server === '/' ? safeReturnTo('/' + takeLoginReturn()) : server;
  // Another page (a viewer waiting for this sign-in) may listen for this hint.
  // It carries nothing but "check your cookie again"; no token, no destination.
  signinChannel?.postMessage({ type: 'signed-in' });
  clearTimeout(resendTimer);
  // An artifact destination belongs to the viewer, a different document with
  // its own chrome. Navigate there rather than rendering this shell under /v/.
  if (destinationIsArtifact(destination)) { location.replace(destination); return; }
  history.replaceState(null, '', destination);
  state = readState();
  syncSortChosen();
  return showApp();
}
// A link is only ever consumed by this explicit action; a GET never signs in.
$('verify-button').addEventListener('click', async () => {
  $('verify-button').disabled = true;
  message('login-feedback');
  try {
    const data = await api('/api/auth/verify', { method: 'POST', body: { token: loginToken, rememberDevice: $('link-remember').checked } });
    await finishSignin(data);
  } catch (err) {
    // The link was used, expired, or never valid: offer a new one rather than a dead end.
    if (err.status === 401) { loginToken = ''; loginState = 'expired'; showLogin(); }
    else message('login-feedback', err.message, 'error');
  }
  finally { $('verify-button').disabled = false; }
});
$('code-form').addEventListener('submit', async e => {
  e.preventDefault();
  const b = $('code-submit');
  const code = $('login-code').value.replace(/\D/g, '');
  message('login-feedback');
  if (code.length !== 8) { message('login-feedback', 'Enter the 8-digit code from the email.', 'error'); $('login-code').focus(); return; }
  if (!loginChallenge) { message('login-feedback', 'That code cannot be used here. Request a new one below.', 'error'); return; }
  b.disabled = true;
  try {
    const data = await api('/api/auth/verify', { method: 'POST', body: { challenge: loginChallenge, code, rememberDevice: $('code-remember').checked } });
    $('login-code').value = '';
    await finishSignin(data);
  } catch (err) {
    // A code dies after five attempts, so say so and point at a fresh one.
    if (err.status === 401) message('login-feedback', err.message || 'That code is wrong or has expired. You can try again, or request a new one.', 'error');
    else message('login-feedback', err.message, 'error');
  } finally { b.disabled = false; }
});
$('login-code').addEventListener('input', () => {
  const digits = $('login-code').value.replace(/\D/g, '').slice(0, 8);
  if (digits !== $('login-code').value) $('login-code').value = digits;
});
$('different-email').addEventListener('click', backToForm);
// The account menu: appearance, API credentials and sign out, behind one row.
function closeAccountMenu() {
  $('account-menu').hidden = true;
  $('account-name-status').textContent = '';
  if (user) $('account-name-input').value = user.name || '';
  $('account-menu-button').setAttribute('aria-expanded', 'false');
}
$('account-menu-button').addEventListener('click', () => {
  const open = $('account-menu').hidden;
  $('account-menu').hidden = !open;
  $('account-menu-button').setAttribute('aria-expanded', String(open));
});
document.addEventListener('click', e => { if (!$('account-menu').hidden && !e.target.closest('.account')) closeAccountMenu(); });
document.addEventListener('keydown', e => {
  if (e.key === 'Escape' && !$('account-menu').hidden) { e.preventDefault(); closeAccountMenu(); $('account-menu-button').focus(); }
  // Consume the handled key: its browser default can stop loading requests.
  else if (e.key === 'Escape' && filtersOpen()) { e.preventDefault(); closeFilters(); filterFocus().focus(); }
  // Cmd/Ctrl+K focuses the actual search field; it is not a command palette.
  // Never interrupt an open dialog: it may hold a one-time credential or
  // unsaved management edits, and moving focus would risk losing them.
  else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k' && !$('app').hidden && !$('dialog').open) {
    e.preventDefault();
    $('search').focus();
    $('search').select();
  }
});
// A viewer "Find" link arrives as /?view=all#search. Focus the real search
// input once the app is ready, then drop the fragment so it is not resent.
function focusSearchFragment() {
  if (location.hash !== '#search' || !user) return false;
  history.replaceState(null, '', location.pathname + location.search);
  $('search').focus();
  $('search').select();
  return true;
}
$('account-name-form').addEventListener('submit', async e => {
  e.preventDefault();
  const input = $('account-name-input'), status = $('account-name-status'), button = e.currentTarget.querySelector('button');
  const name = input.value.trim();
  if (!name) { status.textContent = 'Enter a name.'; return; }
  button.disabled = true; status.textContent = 'Saving…';
  try {
    const result = await api('/api/session', { method: 'PATCH', body: { name } });
    user = result.user;
    $('account-name').textContent = user.name;
    $('account-avatar').textContent = initials(user.name);
    status.textContent = 'Saved';
  } catch (err) {
    status.textContent = err?.message || 'Could not save your name. Try again.';
    return;
  } finally { button.disabled = false; }
  loadPage().catch(() => {});
});
$('logout').addEventListener('click', async () => {
  $('logout').disabled = true;
  try {
    await api('/api/auth/logout', { method: 'POST' });
    signinChannel?.postMessage({ type: 'signed-out' });
    user = null;
    adoptAccount(null);
    closeDialog();
    history.replaceState(null, '', '/login');
    loginState = 'form';
    showLogin();
  } catch (err) { notify(err.message); }
  finally { $('logout').disabled = false; }
});

const numberedList = () => state.view === 'admin' || (LIBRARY_VIEWS.includes(state.view) && layout === 'list');
function stateUrl(value = state) {
  const p = new URLSearchParams();
  if (value.view !== 'all') p.set('view', value.view);
  if (value.q) p.set('q', value.q);
  if ((LIBRARY_VIEWS.includes(value.view) || value.view === 'admin') && value.view !== 'bin') {
    if (value.collection) p.set('collection', value.collection);
    for (const topic of value.topics || []) p.append('topic', topic);
    if (value.project) p.set('project', value.project);
  }
  if (value.view === 'admin') {
    if (value.ownerId) p.set('ownerId', value.ownerId);
    if (value.status !== 'all') p.set('status', value.status);
    if (value.expiry === 'soon') p.set('expiry', value.expiry);
  }
  if (value.view === 'activity' && value.kind !== 'all') p.set('kind', value.kind);
  if (LIBRARY_VIEWS.includes(value.view)) p.set('layout', layout);
  if (value.view === 'admin' || (LIBRARY_VIEWS.includes(value.view) && layout === 'list')) {
    p.set('page', String(value.page));
    p.set('pageSize', String(value.pageSize));
  } else if (value.n > (value.view === 'activity' ? EVENT_BATCH : BATCH)) p.set('n', String(value.n));
  // What the URL must record. Relevance is the default under a query and recent
  // is the default without one, so an explicit recent needs writing when a
  // query is present; otherwise Back and reload would flip it to relevance. A
  // recent the reader chose is written even without a query, so a reload keeps
  // the choice and the next query treats it as chosen.
  const sortable = LIBRARY_VIEWS.includes(value.view) || value.view === 'admin';
  const sort = sortable ? urlSort(value.sort, value.q, sortChosen) : null;
  if (sort) p.set('sort', sort);
  return '/' + (p.size ? '?' + p : '');
}
function writeUrl(replace = false, previousFocus = libraryFocus(), previousScroll = window.scrollY) {
  if (!replace) history.replaceState({ ...history.state, libraryFocus: previousFocus, libraryScroll: previousScroll }, '', location.href);
  history[replace ? 'replaceState' : 'pushState'](replace ? history.state : null, '', stateUrl());
  refreshViewerLinks();
}
function closeNavigation() {
  document.querySelector('.sidebar').classList.remove('expanded');
  $('nav-toggle').setAttribute('aria-expanded', 'false');
  closeAccountMenu();
  closeFilters();
}
$('nav-toggle').addEventListener('click', () => {
  const expanded = document.querySelector('.sidebar').classList.toggle('expanded');
  $('nav-toggle').setAttribute('aria-expanded', String(expanded));
});
function resetPagination() {
  state = resetPage(state);
  state.n = state.view === 'activity' ? EVENT_BATCH : BATCH;
  nextCursor = null; shownCount = 0;
  lastListPage = null;
  pageFocus = null;
}
// A new view, scope, filter or Back/Forward restates the sort from its URL, so
// a choice made in one view is neither carried into nor misread in another.
function syncSortChosen() { sortChosen = currentSortState().chosen; }
function navigate(view) {
  closeDialog();
  clearTimeout(searchTimer);
  const sortable = LIBRARY_VIEWS.includes(view) || view === 'admin';
  const sort = !sortable && state.sort === 'expiry' ? 'recent' : state.sort;
  state = { view, q: '', ownerId: '', collection: '', topics: [], project: '', status: 'all', expiry: 'all', kind: 'all', n: BATCH, page: 1, pageSize: state.pageSize, sort: sortAfterQuery(sort, 'q', '', sortChosen) };
  selectedIds.clear();
  lastSelectedIndex = -1;
  renderBulkBar();
  resetPagination();
  writeUrl();
  syncSortChosen();
  closeNavigation();
  loadPage();
  $('main').focus();
}
// All/Mine/Shared and Archived switch which library slice is shown. They are
// filters on the current list: keep the search query and sort, reset pagination.
function setScope(view) {
  closeDialog();
  clearTimeout(searchTimer);
  state.view = view;
  state.ownerId = ''; state.status = 'all'; state.expiry = 'all'; state.kind = 'all';
  if (view === 'bin') { state.collection = ''; state.topics = []; state.project = ''; }
  selectedIds.clear();
  lastSelectedIndex = -1;
  renderBulkBar();
  resetPagination();
  writeUrl();
  syncSortChosen();
  closeNavigation();
  loadPage();
  $('main').focus();
}
document.querySelectorAll('[data-view]').forEach(b => {
  if (b.hasAttribute('data-scope')) b.addEventListener('click', () => setScope(b.dataset.view));
  else b.addEventListener('click', () => navigate(b.dataset.view));
});
window.addEventListener('popstate', e => {
  closeDialog();
  clearTimeout(searchTimer);
  rememberConfirmedPosition();
  const previousPaged = numberedList();
  state = readState();
  syncSortChosen();
  pageFocus = e.state?.libraryFocus || { pager: 'top', control: 'current' };
  restoreScroll = Number.isFinite(e.state?.libraryScroll) && e.state.libraryScroll >= 0 ? e.state.libraryScroll : null;
  const pageNavigation = previousPaged && numberedList() && confirmedPage?.context === listContext(state);
  if (user) loadPage({ pageNavigation, historyNavigation: true });
});
// The Filters control is progressive disclosure: owner/status/expiry/sort live
// in one labeled popover instead of a permanent row of competing controls.
const filterFocus = () => $('filter-toggle');
function filtersOpen() { return !$('filter-popover').hidden; }
function positionFilters() {
  const popover=$('filter-popover'),anchor=$('filter-toggle').getBoundingClientRect();
  const bounds=popover.getBoundingClientRect();
  const left=Math.max(16,Math.min(anchor.right-bounds.width,innerWidth-bounds.width-16));
  const below=anchor.bottom+6,above=anchor.top-bounds.height-6;
  const preferred=below+bounds.height<=innerHeight-16?below:above>=16?above:Math.max(16,innerHeight-bounds.height-16);
  popover.style.left=`${left}px`;popover.style.top=`${preferred}px`;
}
function openFilters() {
  if ($('filter-toggle').hidden) return;
  $('filter-popover').hidden = false;
  $('filter-popover').scrollTop=0;
  positionFilters();
  $('filter-toggle').setAttribute('aria-expanded', 'true');
  const first = $('owner-filter').hidden ? $('status-filter').querySelector('button') : $('owner-filter');
  first?.focus();
}
function closeFilters() {
  if ($('filter-popover').hidden) return;
  $('filter-popover').hidden = true;
  $('filter-toggle').setAttribute('aria-expanded', 'false');
}
document.addEventListener('click', e => {
  if (filtersOpen() && !e.target.closest('#filter-popover') && !e.target.closest('#filter-toggle')) closeFilters();
});
window.addEventListener('resize',()=>{if(filtersOpen())positionFilters()});
document.addEventListener('scroll',e=>{if(filtersOpen()&&!$('filter-popover').contains(e.target))closeFilters()},true);
if ($('filter-toggle')) $('filter-toggle').addEventListener('click', () => { if (filtersOpen()) closeFilters(); else openFilters(); });
if ($('popover-close')) $('popover-close').addEventListener('click', () => { closeFilters(); filterFocus().focus(); });
if ($('popover-done')) $('popover-done').addEventListener('click', () => { closeFilters(); filterFocus().focus(); });
function updateQuery(query) {
  const previous = state.q;
  state.q = query;
  // Typing a query where there was none keeps a sort the reader chose;
  // clearing the query returns the relevance default to recent.
  if (LIBRARY_VIEWS.includes(state.view) || state.view === 'admin') {
    const previousSort = state.sort;
    state.sort = sortAfterQuery(state.sort, previous, state.q, sortChosen);
    if (state.sort !== previousSort) sortChosen = false;
  }
  resetPagination();
}
function search() {
  updateQuery($('search').value);
  writeUrl(true);
  loadPage();
}
$('search').addEventListener('input', () => { clearTimeout(searchTimer); searchTimer = setTimeout(search, 250); });
$('filters').addEventListener('submit', e => { e.preventDefault(); clearTimeout(searchTimer); search(); });
$('sort').addEventListener('change', () => chooseSort($('sort').value));
$('owner-filter').addEventListener('change', () => {
  state.ownerId = $('owner-filter').value;
  resetPagination(); writeUrl(); loadPage();
});
$('expiry-filter').addEventListener('change', () => {
  state.expiry = $('expiry-filter').value;
  resetPagination(); writeUrl(); loadPage();
});
function clearFilters() {
  clearTimeout(searchTimer);
  const previous = state.q;
  state.q = ''; state.ownerId = ''; state.collection = ''; state.topics = []; state.project = ''; state.status = 'all'; state.expiry = 'all'; state.kind = 'all';
  // Inventory exposes expiry ordering as a removable filter, unlike the library.
  if (state.view === 'admin' && state.sort === 'expiry') { state.sort = 'recent'; sortChosen = false; }
  if (LIBRARY_VIEWS.includes(state.view) || state.view === 'admin') {
    const previousSort = state.sort;
    state.sort = sortAfterQuery(state.sort, previous, '', sortChosen);
    if (state.sort !== previousSort) sortChosen = false;
  }
  resetPagination(); writeUrl(); loadPage();
}
$('clear-filters').addEventListener('click', clearFilters);
if ($('popover-clear')) $('popover-clear').addEventListener('click', () => { clearFilters(); closeFilters(); filterFocus().focus(); });
document.querySelectorAll('#status-filter [data-status]').forEach(b => b.addEventListener('click', () => {
  if (state.status === b.dataset.status) return;
  state.status = b.dataset.status;
  resetPagination(); writeUrl(); loadPage();
}));
function renderStatusCounts(counts) {
  document.querySelectorAll('#status-filter [data-status]').forEach(b => {
    const n = counts?.[b.dataset.status];
    b.querySelector('small').textContent = Number.isFinite(n) ? String(n) : '';
  });
}
// Said only when the index cannot answer the whole question, and said even
// when a search returns no rows: an empty result is not proof of absence.
function renderCoverage(coverage) {
  const note = coverageNote(coverage);
  $('search-coverage').textContent = note;
  $('search-coverage').hidden = !note;
}

// Building the content index is an explicit owner action on the inventory.
// Nothing here runs on page load: the status is read only when the owner opens
// this panel, a build starts only from its button, and polling stops as soon
// as the panel closes, the view changes, or the account does. No state is
// stored in the browser.
const searchIndexBackfill = createSearchIndexBackfill({
  api,
  isOwnerAdminView: () => user?.role === 'owner' && state.view === 'admin',
  getEpoch: () => accountEpoch,
});
const hideSearchIndexPanel = () => searchIndexBackfill.hide();

document.querySelectorAll('[data-layout]').forEach(b => b.addEventListener('click', () => {
  if (layout === b.dataset.layout) return;
  clearTimeout(searchTimer);
  if ($('search').value !== state.q) updateQuery($('search').value);
  if (layout === 'list') lastListPage = { context: listContext(state), page: state.page, pageSize: state.pageSize };
  layout = b.dataset.layout;
  if (layout === 'list') Object.assign(state, restoreListPage(state, lastListPage));
  preferences.layout = layout;
  savePreferences();
  writeUrl();
  loadPage();
}));

function focusPageControl(focus) {
  if (!focus) return;
  let target;
  if (['top', 'bottom'].includes(focus.pager)) {
    const pager = $(`list-pagination-${focus.pager}`);
    const control = ['current', 'size', 'jump'].includes(focus.control) ? focus.control : 'current';
    target = pager?.querySelector(`[data-page-control="${control}"]`);
    if (!target || !target.getClientRects().length) target = pager?.querySelector('.page-summary');
    if (!target || !target.getClientRects().length) target = pager?.querySelector('.page-range');
  } else if (focus.key) {
    target = [...document.querySelectorAll('[data-library-focus]')].find(n => n.dataset.libraryFocus === focus.key);
    const actions = { star: '.row-star, .star-button', manage: '.artifact-menu', details: '.artifact-details-button', sharing: '.sharing-summary' };
    if (Object.hasOwn(actions, focus.action)) target = target?.closest('tr, article')?.querySelector(actions[focus.action]) || target;
  } else if (focus.id) target = $(focus.id);
  if (target && !target.closest('[hidden]')) target.focus({ preventScroll: true });
}
function libraryFocus(target = document.activeElement) {
  const pager = target?.closest?.('[data-pager-position]');
  if (pager) return { pager: pager.dataset.pagerPosition, control: target.dataset.pageControl || 'current' };
  if (target?.dataset?.libraryFocus) return { key: target.dataset.libraryFocus };
  const title = target?.closest?.('tr, article')?.querySelector('[data-library-focus]');
  if (title) {
    const action = target.matches('.row-star, .star-button') ? 'star' : target.matches('.artifact-menu') ? 'manage' : target.matches('.artifact-details-button') ? 'details' : target.matches('.sharing-summary') ? 'sharing' : null;
    return { key: title.dataset.libraryFocus, action };
  }
  return target?.id ? { id: target.id } : null;
}
function rememberConfirmedPosition() {
  if (confirmedPage && numberedList() && $('content').getAttribute('aria-busy') !== 'true' && confirmedPage.context === listContext(state) && confirmedPage.state.page === state.page && confirmedPage.state.pageSize === state.pageSize) {
    confirmedPage.scroll = window.scrollY;
  }
}
function goToPage(page, pageSize = state.pageSize, focus = { pager: 'top', control: 'current' }) {
  if (!user || !numberedList() || $('content').getAttribute('aria-busy') === 'true') return;
  if ($('search').value !== state.q) { clearTimeout(searchTimer); search(); return; }
  clearTimeout(searchTimer);
  rememberConfirmedPosition();
  const previousFocus = libraryFocus();
  const previousScroll = window.scrollY;
  state = { ...state, page, pageSize };
  pageFocus = focus;
  loadPage({ pageNavigation: true, previousFocus, previousScroll });
}
function renderPageControls(loading = false) {
  const confirmed = confirmedPage && numberedList() && confirmedPage.context === listContext(state) ? confirmedPage : null;
  for (const position of ['top', 'bottom']) {
    const nav = $(`list-pagination-${position}`);
    nav.hidden = !confirmed;
    nav.replaceChildren();
    if (!confirmed) continue;
    const { range, state: pageState } = confirmed;
    const page = range.page;
    const rangeText = range.total ? `${range.first}–${range.last} of ${range.total}` : '0 results';
    const rangeLine = node('span', { className: 'page-range tiny', tabIndex: -1, textContent: loading ? 'Loading…' : rangeText });
    const summary = node('span', { className: 'page-summary', tabIndex: -1, textContent: loading ? 'Loading…' : `Page ${page} of ${range.pages}` });
    const links = node('div', { className: 'page-links' });
    const link = (label, text, destination, className = '', disabled = false) => {
      const anchor = node('a', { href: stateUrl({ ...pageState, page: destination }), className: `page-link ${className}`, textContent: text, ariaLabel: label });
      if (loading || disabled) { anchor.setAttribute('aria-disabled', 'true'); anchor.tabIndex = -1; }
      anchor.addEventListener('click', e => {
        if (loading || disabled) { e.preventDefault(); return; }
        if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
        e.preventDefault();
        if (destination === page) return;
        goToPage(destination, pageState.pageSize, { pager: position, control: 'current' });
      });
      return anchor;
    };
    links.append(link('First page', '«', 1, 'page-edge', page === 1), link('Previous page', '‹', Math.max(1, page - 1), '', page === 1));
    const numbers = node('span', { className: 'page-numbers' });
    for (const number of pageNumbers(page, range.pages)) {
      if (number === 'ellipsis') numbers.append(node('span', { className: 'page-ellipsis', textContent: '…', ariaHidden: 'true' }));
      else {
        const anchor = link(`Page ${number}`, String(number), number);
        if (number === page) { anchor.setAttribute('aria-current', 'page'); anchor.dataset.pageControl = 'current'; }
        numbers.append(anchor);
      }
    }
    links.append(numbers, summary, link('Next page', '›', Math.min(range.pages, page + 1), '', page === range.pages), link('Last page', '»', range.pages, 'page-edge', page === range.pages));
    const size = node('select', { ariaLabel: 'Artifacts per page', disabled: loading });
    size.dataset.pageControl = 'size';
    for (const count of PAGE_SIZES) size.append(node('option', { value: String(count), textContent: String(count) }));
    size.value = String(pageState.pageSize);
    size.addEventListener('change', () => goToPage(pageForSize(page, pageState.pageSize, Number(size.value)), Number(size.value), { pager: position, control: 'size' }));
    const sizeLabel = node('label', { className: 'page-size' }, 'Per page', size);
    const jump = node('input', { type: 'number', min: '1', max: String(range.pages), step: '1', inputMode: 'numeric', value: String(page), required: true, ariaLabel: 'Jump to page', disabled: loading });
    jump.dataset.pageControl = 'jump';
    const jumpLabel = node('label', { className: 'page-jump-label' }, 'Jump to', jump);
    const go = node('button', { type: 'submit', textContent: 'Go', ariaLabel: 'Go to page', disabled: loading });
    const form = node('form', { className: 'page-jump' }, jumpLabel, go);
    jump.addEventListener('input', () => jump.setCustomValidity(''));
    form.addEventListener('submit', e => {
      e.preventDefault();
      const destination = validJump(jump.value, range.pages);
      if (destination === null) { jump.setCustomValidity(`Enter a whole page number from 1 to ${range.pages}.`); jump.reportValidity(); return; }
      jump.setCustomValidity('');
      if (destination !== page) goToPage(destination, pageState.pageSize, { pager: position, control: 'jump' });
    });
    nav.append(rangeLine, ...(range.pages > 1 ? [links] : []), node('div', { className: 'page-options' }, sizeLabel, ...(range.pages > 1 ? [form] : [])));
    nav.setAttribute('aria-busy', String(loading));
  }
}
// "Show more" appends the next batch to the list already on the page.
$('more').addEventListener('click', async () => {
  if (!nextCursor || !user) return;
  const seq = loadSequence;
  const view = state.view;
  const first = $('content').querySelectorAll('[role="listitem"], .library-row').length;
  $('more').disabled = true;
  try {
    if (view === 'activity') {
      const data = await api(`/api/admin/activity?${new URLSearchParams({ limit: String(EVENT_BATCH), cursor: nextCursor, q: state.q, ...(state.kind === 'all' ? {} : { kind: state.kind }) })}`);
      if (seq !== loadSequence) return;
      activityEvents.push(...data.events); nextCursor = data.nextCursor;
      state.n = activityEvents.length; writeUrl(true);
      renderActivity();
    } else if (view === 'publications') {
      const data = await api('/api/publications?' + new URLSearchParams({ cursor: nextCursor }));
      if (seq !== loadSequence) return;
      renderPublications(data.publications, true);
      shownCount += data.publications.length; nextCursor = data.nextCursor;
      moreStatus(shownCount, null, 'published link');
    } else {
      const inventory = view === 'admin';
      const p = new URLSearchParams({ q: state.q, limit: String(BATCH), sort: state.sort, cursor: nextCursor });
      if (state.collection) p.set('collection', state.collection);
      for (const topic of state.topics || []) p.append('topic', topic);
      if (state.project) p.set('project', state.project);
      if (inventory) { p.set('status', state.status); if (state.ownerId) p.set('ownerId', state.ownerId); if (state.expiry === 'soon') p.set('expiry', 'soon'); } else p.set('view', view);
      const data = await api(`${inventory ? '/api/admin/artifacts' : '/api/library'}?${p}`);
      if (seq !== loadSequence) return;
      renderArtifacts(data.artifacts, inventory, true);
      shownCount += data.artifacts.length; nextCursor = data.nextCursor;
      state.n = shownCount; writeUrl(true);
      moreStatus(shownCount, data.total, 'artifact');
    }
    $('content').querySelectorAll('[role="listitem"], .library-row')[first]?.querySelector('a, button')?.focus({ preventScroll: true });
  } catch (err) { notify(err.message); }
  finally { $('more').disabled = false; }
});
/** The line under the list: what is shown of what, and whether more can be loaded. */
function moreStatus(shown, total, noun) {
  const more = !!nextCursor;
  $('pagination').hidden = !more && !(total !== null && shown >= total && shown > BATCH);
  $('more').hidden = !more;
  $('more').textContent = `Show ${BATCH} more`;
  $('shown').textContent = total === null ? `${shown} ${noun}${shown === 1 ? '' : 's'} shown` : `${shown} of ${total} shown`;
}

/** Active inventory filters as removable chips, plus the count on the Filters button. */
function renderActiveFilters() {
  const chips = $('filter-chips');
  const inventory = state.view === 'admin';
  const activity = state.view === 'activity';
  const plan = [];
  if (state.q) plan.push(['q', `Search: ${state.q}`]);
  if (state.collection) plan.push(['collection', `Collection: ${state.collection}`]);
  for (const topic of state.topics || []) plan.push([`topic:${topic}`, `#${topic}`]);
  if (state.project) plan.push(['project', `Repo: ${state.project}`]);
  if (activity && state.kind !== 'all') plan.push(['kind', KIND_LABELS[state.kind]]);
  if (inventory) {
    if (state.ownerId) {
      const option = [...$('owner-filter').options].find(o => o.value === state.ownerId);
      plan.push(['ownerId', `Owner: ${option?.textContent || state.ownerId}`]);
    }
    if (state.status !== 'all') plan.push(['status', state.status === 'archived' ? 'Archived' : 'Active']);
    if (state.expiry === 'soon') plan.push(['expiry', 'Expiring in 7 days']);
    if (state.sort === 'expiry') plan.push(['sort', 'Expires soonest']);
  }
  chips.replaceChildren(...plan.map(([key, text]) => {
    const chip = button(text, () => removeFilter(key), 'filter-chip');
    chip.setAttribute('aria-label', `Remove filter: ${text}`);
    return chip;
  }));
  const count = plan.length;
  $('filter-count').textContent = count ? String(count) : '';
  $('filter-count').hidden = !count;
  $('filter-toggle').setAttribute('aria-label', count ? `Filters, ${count} active` : 'Filters');
  $('clear-filters').hidden = !count;
}
function removeFilter(key) {
  clearTimeout(searchTimer);
  const previous = state.q;
  if (key === 'q') { state.q = ''; $('search').value = ''; }
  if (key === 'collection') state.collection = '';
  if (key.startsWith('topic:')) state.topics = (state.topics || []).filter(t => t !== key.slice(6));
  if (key === 'project') state.project = '';
  if (key === 'ownerId') { state.ownerId = ''; $('owner-filter').value = ''; }
  if (key === 'status') { state.status = 'all'; }
  if (key === 'expiry') { state.expiry = 'all'; $('expiry-filter').value = 'all'; }
  if (key === 'sort') { state.sort = 'recent'; $('sort').value = 'recent'; sortChosen = false; }
  if (key === 'kind') state.kind = 'all';
  if (key === 'q' && (LIBRARY_VIEWS.includes(state.view) || state.view === 'admin')) {
    const previousSort = state.sort;
    state.sort = sortAfterQuery(state.sort, previous, state.q, sortChosen);
    if (state.sort !== previousSort) sortChosen = false;
  }
  resetPagination(); writeUrl(); loadPage();
}

function renderFacets() {
  const colGroup = $('collections-group'), colList = $('collections-list');
  const topicGroup = $('topics-group'), topicList = $('topics-list');
  if (!colGroup || !topicGroup) return;
  const activeCols = libraryCollections || [];
  colGroup.hidden = !activeCols.length;
  colList.replaceChildren(...activeCols.map(c => {
    const active = state.collection === c.name;
    const dot = node('span', { className: 'collection-dot', ariaHidden: 'true' });
    dot.dataset.dot = String(collectionColorIndex(c.name));
    const btn = node('button', { type: 'button', className: 'facet-button', title: c.name },
      node('span', { className: 'facet-name' }, dot, document.createTextNode(c.name)),
      node('span', { className: 'facet-count', textContent: String(c.count) }));
    if (active) btn.setAttribute('aria-current', 'true');
    btn.addEventListener('click', () => toggleCollectionFilter(c.name));
    return btn;
  }));
  const activeTopics = libraryTopics || [];
  topicGroup.hidden = !activeTopics.length;
  topicList.replaceChildren(...activeTopics.map(t => {
    const active = (state.topics || []).includes(t.name);
    const btn = node('button', { type: 'button', className: 'facet-button', title: `#${t.name}` },
      node('span', { className: 'facet-name', textContent: `#${t.name}` }),
      node('span', { className: 'facet-count', textContent: String(t.count) }));
    btn.setAttribute('aria-pressed', String(active));
    btn.addEventListener('click', () => toggleTopicFilter(t.name));
    return btn;
  }));
}
function ensureFilterableView() {
  if (!LIBRARY_VIEWS.includes(state.view) && state.view !== 'admin') state.view = 'all';
  if (state.view === 'bin') state.view = 'all';
}
function toggleCollectionFilter(name) {
  ensureFilterableView();
  state.collection = state.collection === name ? '' : name;
  selectedIds.clear();
  lastSelectedIndex = -1;
  renderBulkBar();
  resetPagination(); writeUrl(); closeNavigation(); loadPage();
}
function toggleTopicFilter(name) {
  ensureFilterableView();
  const cur = new Set(state.topics || []);
  if (cur.has(name)) cur.delete(name); else if (cur.size < 12) cur.add(name);
  state.topics = [...cur].sort();
  selectedIds.clear();
  lastSelectedIndex = -1;
  renderBulkBar();
  resetPagination(); writeUrl(); closeNavigation(); loadPage();
}
function toggleProjectFilter(name) {
  ensureFilterableView();
  state.project = state.project === name ? '' : name;
  selectedIds.clear();
  lastSelectedIndex = -1;
  renderBulkBar();
  resetPagination(); writeUrl(); closeNavigation(); loadPage();
}
function renderBulkBar() {
  const bar = $('bulk-bar');
  if (!bar) return;
  const ids = [...selectedIds];
  bar.hidden = !ids.length;
  if (ids.length) $('bulk-count').textContent = `${ids.length} artifact${ids.length === 1 ? '' : 's'} selected`;
  const selectAll = $('content').querySelector('.table-select-all');
  if (selectAll && visibleManageableIds.length) {
    const allChecked = visibleManageableIds.every(id => selectedIds.has(id));
    const someChecked = visibleManageableIds.some(id => selectedIds.has(id));
    selectAll.checked = allChecked;
    selectAll.indeterminate = !allChecked && someChecked;
  }
}
function toggleSelect(id, checked, shiftKey = false) {
  const idx = visibleManageableIds.indexOf(id);
  if (shiftKey && lastSelectedIndex >= 0 && idx >= 0) {
    const [lo, hi] = idx < lastSelectedIndex ? [idx, lastSelectedIndex] : [lastSelectedIndex, idx];
    for (let i = lo; i <= hi; i++) {
      if (checked) selectedIds.add(visibleManageableIds[i]);
      else selectedIds.delete(visibleManageableIds[i]);
    }
    syncSelectionDom();
  } else {
    if (checked) selectedIds.add(id); else selectedIds.delete(id);
    syncSelectionDom();
  }
  lastSelectedIndex = idx;
  renderBulkBar();
}
function syncSelectionDom() {
  for (const box of $('content').querySelectorAll('.row-select[data-artifact-id]')) {
    const on = selectedIds.has(box.dataset.artifactId);
    box.checked = on;
    box.closest('.library-row, .artifact-card')?.classList.toggle('is-selected', on);
  }
}
function orgChipsFor(item) {
  const hasAny = !!item.collection || (item.topics && item.topics.length) || (item.canManage && item.project);
  if (!hasAny) return null;
  const wrap = node('div', { className: 'org-chips' });
  if (item.collection) {
    const dot = node('span', { className: 'collection-dot', ariaHidden: 'true' });
    dot.dataset.dot = String(collectionColorIndex(item.collection));
    const pill = button('', () => toggleCollectionFilter(item.collection), `org-chip${state.collection === item.collection ? ' is-active' : ''}`);
    pill.append(dot, document.createTextNode(item.collection));
    pill.setAttribute('aria-label', `Filter by collection ${item.collection}`);
    wrap.append(pill);
  }
  for (const topic of item.topics || []) {
    const chip = button(`#${topic}`, () => toggleTopicFilter(topic), `org-chip topic${(state.topics || []).includes(topic) ? ' is-active' : ''}`);
    chip.setAttribute('aria-label', `Filter by topic ${topic}`);
    wrap.append(chip);
  }
  if (item.canManage && item.project) {
    if (quarryOrigin) {
      const link = node('a', {
        className: 'org-chip repo',
        href: `${quarryOrigin}/r/${item.project}`,
        target: '_blank',
        rel: 'noopener',
        textContent: item.project,
        title: `Open ${item.project} on Quarry`,
      });
      wrap.append(link);
    } else {
      const repoBtn = button(item.project, () => toggleProjectFilter(item.project), `org-chip repo${state.project === item.project ? ' is-active' : ''}`);
      repoBtn.setAttribute('aria-label', `Filter by repository ${item.project}`);
      wrap.append(repoBtn);
    }
  }
  return wrap;
}
if ($('bulk-collection-btn')) $('bulk-collection-btn').addEventListener('click', () => openBulkOrganize([...selectedIds], 'collection'));
if ($('bulk-topics-btn')) $('bulk-topics-btn').addEventListener('click', () => openBulkOrganize([...selectedIds], 'topics'));
if ($('bulk-clear-btn')) $('bulk-clear-btn').addEventListener('click', () => { selectedIds.clear(); lastSelectedIndex = -1; syncSelectionDom(); renderBulkBar(); });

let recentLoaded = false;
// Recent links come from the same authorized library query the list uses.
// They live in memory only, and never claim an artifact the account cannot open.
function renderRecent() {
  const group = $('recent-group'), list = $('recent-list');
  group.hidden = !recentItems.length;
  list.replaceChildren(...recentItems.map(item => {
    const link = node('a', { className: 'nav-button', href: viewerUrl(item), title: item.title || 'Untitled artifact' },
      node('span', { className: 'nav-icon', ariaHidden: 'true' }), node('span', { textContent: item.title || 'Untitled artifact' }));
    link.firstChild.innerHTML = iconSvg(resolveIcon(item.icon, item.title));
    link.dataset.libraryFocus = `recent:${item.id}`;
    link.addEventListener('click', rememberLibraryNavigation);
    return link;
  }));
}
async function loadRecent(force = false) {
  if (!user || (recentLoaded && !force)) return;
  const epoch = accountEpoch, request = ++recentRequest;
  recentLoaded = true;
  try {
    const data = await api('/api/library?' + new URLSearchParams({ view: 'all', sort: 'recent', limit: '3' }));
    if (epoch !== accountEpoch || request !== recentRequest) return;
    recentItems = (data.artifacts || []).filter(item => !item.archived).slice(0, 3);
    renderRecent();
  } catch {
    // An obsolete failure must not invalidate the new account's completed list.
    if (epoch === accountEpoch && request === recentRequest) recentLoaded = false;
  }
}

async function showApp() {
  if (!user) return showLogin();
  document.documentElement.removeAttribute('data-system-appearance');
  restoreLibraryNavigation();
  $('boot').hidden = true;
  $('login').hidden = true;
  $('app').hidden = false;
  $('account-name').textContent = user.name || user.email;
  $('account-email').textContent = user.email;
  $('account-avatar').textContent = initials(user.name || user.email);
  $('account-role').textContent = user.role === 'owner' ? 'Instance owner' : 'Member';
  $('account-name-input').value = user.name || '';
  document.querySelectorAll('[data-owner-only]').forEach(n => { n.hidden = user.role !== 'owner'; });
  await loadPage();
  loadRecent();
  focusSearchFragment();
}
// Points a search at Archived without assuming the reader may open it there:
// the link is a navigation, not a claim about what it will find.
function searchEmptyNote() {
  const link = node('a', { href: '/?view=archived', textContent: 'Search archived work' });
  link.addEventListener('click', e => { e.preventDefault(); setScope('archived'); });
  return node('p', { className: 'empty-hint' }, 'Archived artifacts are searched separately. ', link);
}
async function loadPeople() {
  const epoch = accountEpoch;
  const data = await api('/api/people');
  if (epoch !== accountEpoch) throw staleAccountRequest();
  people = data.users;
  return people;
}
function setOptions(select, entries, first) {
  const selected = select.value;
  select.replaceChildren(...(first ? [node('option', { value: '', textContent: first })] : []),
    ...entries.map(p => node('option', { value: p.id, textContent: p.name ? `${p.name} (${p.email})` : p.email })));
  select.value = [...select.options].some(o => o.value === selected) ? selected : (select.options[0]?.value || '');
}
async function loadPage(options = {}) {
  if (!user) return;
  if (ADMIN_VIEWS.includes(state.view) && user.role !== 'owner') {
    state = { ...state, view: 'all', ownerId: '', status: 'all', expiry: 'all', kind: 'all', sort: state.sort === 'expiry' ? 'recent' : state.sort };
    resetPagination(); writeUrl(true);
    syncSortChosen();
  }
  const seq = ++loadSequence;
  const view = state.view;
  const library = LIBRARY_VIEWS.includes(view);
  const inventory = view === 'admin';
  const paged = numberedList();
  const searchFilled = !!state.q.trim();
  const canRankMatches = searchFilled && (library || inventory);
  if (!canRankMatches && state.sort === 'relevance') state.sort = 'recent';
  const requestedState = { ...state };
  const previousConfirmed = confirmedPage;
  const keepConfirmed = options.pageNavigation && paged && previousConfirmed?.context === listContext(state);
  let pageLoadSucceeded = false;
  $('page-title').textContent = VIEWS[view][0];
  $('page-description').textContent = VIEWS[view][1];
  document.title = `${VIEWS[view][0]} · Catalyst`;
  // Scope is a filter on the library, so All/Mine/Shared all mark "Library".
  const currentView = LIBRARY_NAV_VIEWS.includes(view) && view !== 'starred' && view !== 'archived' && view !== 'bin' ? 'all' : view;
  document.querySelectorAll('.sidebar [data-view]').forEach(b => {
    if (b.dataset.view === currentView) b.setAttribute('aria-current', 'page');
    else b.removeAttribute('aria-current');
  });
  $('filters').hidden = !library && !inventory && view !== 'people' && view !== 'activity';
  // Keep Sort visible in the toolbar for both Library and Inventory.
  $('sort-field').hidden = !library && !inventory;
  $('sort-slot').append($('sort-field'));
  $('sort-label').className = 'sr-only';
  $('filter-sort-slot').hidden = true;
  const searchLabel = view === 'people' ? 'Search people' : view === 'activity' ? 'Search activity' : 'Search artifacts';
  $('search-label').textContent = searchLabel;
  // The library's search stays a plain, labeled field; people/activity keep a
  // visible label once a search is in play.
  $('search-label').className = library && !searchFilled ? 'sr-only' : 'search-label';
  $('search-label').textContent = library ? 'Search artifacts by title and page content' : searchLabel;
  $('search').placeholder = view === 'people' ? 'Name or email…' : view === 'activity' ? 'Person, artifact or ID…' : 'Search titles and page content…';
  $('scopes').hidden = !library;
  // Archived stays one click away from the library without becoming a sixth peer.
  $('archived-link').hidden = !LIBRARY_NAV_VIEWS.includes(view);
  $('archived-link').setAttribute('aria-pressed', String(view === 'archived'));
  $('bin-link').hidden = !LIBRARY_NAV_VIEWS.includes(view);
  $('bin-link').setAttribute('aria-pressed', String(view === 'bin'));
  document.querySelectorAll('#scopes [data-view]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.view === view)));
  $('layout-switch').hidden = !library;
  $('filter-toggle').hidden = !inventory;
  $('owner-field').hidden = !inventory;
  $('expiry-field').hidden = !inventory;
  $('status-field').hidden = !inventory;
  $('owner-filter').hidden = !inventory;
  $('status-filter').hidden = !inventory;
  $('expiry-filter').hidden = !inventory;
  $('sort').querySelector('[value="expiry"]').hidden = !library && !inventory;
  $('sort').querySelector('[value="expiry"]').disabled = !library && !inventory;
  // Best match is only meaningful while a query is present, and only in the
  // library and inventory. Other views keep their own ordering.
  const relevance = $('sort').querySelector('[value="relevance"]');
  relevance.hidden = !canRankMatches;
  relevance.disabled = relevance.hidden;
  if (!inventory) closeFilters();
  $('expiry-filter').value = state.expiry;
  renderActiveFilters();
  $('inventory-note').hidden = !inventory;
  $('inventory-note').textContent = `Expiration moves an artifact to the recycle bin for 30 days, then deletes it. Public copies remain until unpublished. Times shown in ${timeZoneName()}.`;
  // The content index belongs to the owner's inventory. Leaving it stops any
  // progress polling and forgets the last line; reopening reads afresh.
  const ownerInventory = inventory && user?.role === 'owner';
  if (!ownerInventory) hideSearchIndexPanel();
  else $('search-index-panel').hidden = false;
  $('privacy-note').hidden = !library && !inventory;
  clearPreviews();
  $('sort').value = state.sort;
  $('search').value = state.q;
  document.querySelectorAll('#status-filter [data-status]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.status === state.status)));
  document.querySelectorAll('[data-layout]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.layout === layout)));
  const action = library && view !== 'archived' && view !== 'bin' ? ['Publish artifact', openUpload] : view === 'people' ? ['Invite someone', openInvite] : view === 'credentials' ? ['Create credential', openCreateCredential] : view === 'publications' && user.role === 'owner' ? ['Clean up unpublished files', openPublicationCleanup] : null;
  $('page-action').hidden = !action;
  $('page-action').onclick = action ? action[1] : null;
  $('page-action').textContent = action?.[0] || '';
  $('pagination').hidden = true;
  $('result-status').classList.toggle('sr-only', paged);
  renderPageControls(true);
  $('result-status').textContent = paged ? `Loading page ${state.page}…` : 'Loading…';
  message('page-error');
  $('content').setAttribute('aria-busy', 'true');
  // A refresh of the same view keeps the useful list on screen; only a view
  // with nothing rendered yet gets the loading placeholder.
  const hadContent = renderedView === view && $('content').childElementCount > 0;
  if (!hadContent) $('content').replaceChildren(node('div', { className: 'loading', textContent: `Loading ${inventory ? 'the instance inventory' : view === 'people' ? 'people and invitations' : view === 'activity' ? 'activity' : view === 'credentials' ? 'credentials' : view === 'publications' ? 'published links' : 'your work'}…` }));
  else $('content').classList.add('is-refreshing');
  try {
    if (!(library || inventory)) {
      selectedIds.clear();
      lastSelectedIndex = -1;
      renderBulkBar();
      renderCoverage(null);
      hideSearchIndexPanel();
    }
    if (library || inventory) {
      if (inventory) {
        const users = await loadPeople();
        if (seq !== loadSequence) return;
        // Invited accounts own nothing yet; suspended ones may, so they stay, marked.
        setOptions($('owner-filter'), users.filter(u => u.status !== 'invited').map(u => (u.status === 'disabled' ? { ...u, name: `${u.name || u.email} (suspended)` } : u)), 'Every owner');
        $('owner-filter').value = state.ownerId;
      }
      const items = []; let total = 0; let counts = null; let cursor = ''; let coverage; let range;
      let collections = null; let topics = null;
      do {
        const p = new URLSearchParams({ q: requestedState.q, sort: requestedState.sort });
        if (paged) { p.set('page', String(requestedState.page)); p.set('pageSize', String(requestedState.pageSize)); }
        else {
          p.set('limit', String(Math.min(100, requestedState.n - items.length)));
          if (cursor) p.set('cursor', cursor);
        }
        if (requestedState.collection) p.set('collection', requestedState.collection);
        for (const topic of requestedState.topics || []) p.append('topic', topic);
        if (requestedState.project) p.set('project', requestedState.project);
        if (inventory) { p.set('status', requestedState.status); if (requestedState.ownerId) p.set('ownerId', requestedState.ownerId); if (requestedState.expiry === 'soon') p.set('expiry', 'soon'); } else p.set('view', view);
        const data = await api(`${inventory ? '/api/admin/artifacts' : '/api/library'}?${p}`);
        if (seq !== loadSequence) return;
        items.push(...data.artifacts); total = data.total; counts = data.counts ?? counts;
        collections = collections ?? data.collections ?? null;
        topics = topics ?? data.topics ?? null;
        coverage = coverage ?? data.searchCoverage;
        cursor = data.nextCursor;
        if (paged) {
          if (!Number.isSafeInteger(total) || total < 0 || !Number.isSafeInteger(data.page) || data.page < 1 || !PAGE_SIZES.includes(data.pageSize)) throw new Error('The page response was incomplete. Try again.');
          range = pageRange(data.page, data.pageSize, total);
          if (range.page !== data.page || items.length !== range.last - range.first + (total ? 1 : 0)) throw new Error('The page response was incomplete. Try again.');
          state.page = data.page; state.pageSize = data.pageSize;
          break;
        }
      } while (cursor && items.length < requestedState.n);
      if (collections !== null) libraryCollections = collections;
      if (topics !== null) libraryTopics = topics;
      renderFacets();
      renderArtifacts(items, inventory);
      renderActiveFilters();
      // Coverage describes how well a search can answer, so it belongs beside
      // a query, including one that returns no rows; the plain shelf says
      // nothing about it.
      renderCoverage(state.q.trim() ? coverage : null);
      if (inventory) renderStatusCounts(counts);
      else {
        // Recent is its own chronological collection, not the first results of
        // a search/scope/name sort. Keep its links on the current return URI.
        renderRecent();
        loadRecent();
      }
      nextCursor = paged ? null : cursor;
      shownCount = items.length;
      const ordering = state.sort === 'expiry' ? 'Expires soonest · never last' : state.sort === 'name' ? 'Name A–Z' : state.sort === 'relevance' ? 'Best match first' : 'Recently updated first';
      $('result-status').textContent = paged ? (total ? `${range.first}–${range.last} of ${total} artifacts · Page ${range.page} of ${range.pages} · ${ordering}` : `0 results · ${ordering}`) : `${total} artifact${total === 1 ? '' : 's'} · ${ordering}`;
      if (paged) {
        confirmedPage = { context: listContext(state), state: { ...state }, range, resultStatus: $('result-status').textContent, layout, sortChosen, url: stateUrl(), scroll: window.scrollY };
        lastListPage = { context: listContext(state), page: state.page, pageSize: state.pageSize };
        writeUrl(!options.pageNavigation || options.historyNavigation, options.previousFocus, options.previousScroll);
        renderPageControls();
      } else {
        state.n = Math.max(BATCH, items.length);
        moreStatus(shownCount, total, 'artifact');
      }
      pageLoadSucceeded = true;
    } else if (view === 'publications') {
      selectedIds.clear(); renderBulkBar();
      const data = await api('/api/publications');
      if (seq !== loadSequence) return;
      renderPublications(data.publications);
      nextCursor = data.nextCursor; shownCount = data.publications.length;
      moreStatus(shownCount, null, 'published link');
      $('result-status').textContent = `Published links · ${user.role === 'owner' ? 'Every account' : 'Created by you'}`;
    } else if (view === 'people') {
      const users = await loadPeople();
      if (seq !== loadSequence) return;
      const q = state.q.trim().toLocaleLowerCase();
      const matching = q ? users.filter(p => `${p.name || ''} ${p.email}`.toLocaleLowerCase().includes(q)) : users;
      renderPeople(matching);
      $('result-status').textContent = `${matching.length}${q ? ` of ${users.length}` : ''} account${matching.length === 1 && !q ? '' : 's'}`;
    } else if (view === 'activity') {
      const events = []; let cursor = '';
      do {
        const data = await api(`/api/admin/activity?${new URLSearchParams({ limit: String(Math.min(EVENT_BATCH, state.n - events.length)), q: state.q, ...(cursor ? { cursor } : {}), ...(state.kind === 'all' ? {} : { kind: state.kind }) })}`);
        if (seq !== loadSequence) return;
        events.push(...data.events); cursor = data.nextCursor;
      } while (cursor && events.length < state.n);
      activityEvents = events; nextCursor = cursor;
      state.n = Math.max(EVENT_BATCH, events.length);
      renderActivity();
    } else {
      const data = await api('/api/credentials');
      if (seq !== loadSequence) return;
      renderCredentials(data.credentials);
      $('result-status').textContent = `${data.credentials.length} credential${data.credentials.length === 1 ? '' : 's'}`;
    }
  } catch (err) {
    if (seq !== loadSequence) return;
    $('content').classList.remove('is-refreshing');
    const transient = !err.status || err.status >= 500 || err.status === 408 || err.status === 429;
    if (keepConfirmed && transient) {
      state = { ...previousConfirmed.state };
      layout = previousConfirmed.layout;
      sortChosen = previousConfirmed.sortChosen;
      confirmedPage = previousConfirmed;
      if (options.historyNavigation) {
        history.replaceState(history.state, '', previousConfirmed.url);
        refreshViewerLinks();
        restoreScroll = previousConfirmed.scroll;
      }
      $('result-status').textContent = previousConfirmed.resultStatus;
      renderPageControls();
      message('page-error', `Could not load page ${requestedState.page}. ${err.message}`);
      const retryFocus = pageFocus;
      const retry = button(`Retry page ${requestedState.page}`, () => goToPage(requestedState.page, requestedState.pageSize, retryFocus));
      retry.id = 'page-retry';
      $('page-error').append(retry);
      retry.focus({ preventScroll: true });
    } else {
      confirmedPage = null;
      renderPageControls();
      $('content').replaceChildren(button('Try again', () => loadPage()));
      $('result-status').textContent = 'Could not load this page.';
      renderCoverage(null);
      if (inventory) renderStatusCounts(null);
      message('page-error', err.message);
    }
    pageFocus = null;
  } finally {
    if (seq === loadSequence) {
      renderedView = view;
      $('content').setAttribute('aria-busy', 'false');
      $('content').classList.remove('is-refreshing');
      const directPageNavigation = pageLoadSucceeded && options.pageNavigation && !options.historyNavigation;
      if (directPageNavigation || restoreScroll !== null || restoreFocus || (pageLoadSucceeded && pageFocus)) {
        const top = restoreScroll;
        const focus = directPageNavigation ? { pager: 'top', control: pageFocus?.control === 'jump' ? 'jump' : 'current' } : pageFocus || restoreFocus;
        restoreScroll = null; restoreFocus = null; pageFocus = null;
        requestAnimationFrame(() => {
          if (seq !== loadSequence) return;
          if (directPageNavigation) {
            const pager = $('list-pagination-top');
            window.scrollTo({ top: Math.max(0, window.scrollY + pager.getBoundingClientRect().top - 12), behavior: 'instant' });
          } else if (top !== null) window.scrollTo({ top, behavior: 'instant' });
          focusPageControl(focus);
        });
      }
    }
  }
}
// Session URLs never carry tokens. Ignore untrusted URL schemes/origins from metadata.
/** A binned artifact answers no link: its title opens the recycle bin dialog. */
function binnedLink(el, item) {
  if (item.binnedAt) el.addEventListener('click', e => { e.preventDefault(); openManage(item); });
  return el;
}
function viewerUrl(item) {
  const query = new URLSearchParams({ returnTo: location.pathname + location.search });
  return `/v/${encodeURIComponent(item.id)}?${query}`;
}
// Links are built while rendering, so "Show more" must rewrite the returnTo on
// rows already on the page; Back then restores the batches the URL records.
function refreshViewerLinks() {
  for (const anchor of document.querySelectorAll('#content a[href^="/v/"], #recent-list a[href^="/v/"]')) {
    try {
      const href = new URL(anchor.getAttribute('href'), location.origin);
      if (href.origin !== location.origin) continue;
      href.searchParams.set('returnTo', location.pathname + location.search);
      anchor.setAttribute('href', href.pathname + href.search);
    } catch { /* A malformed href is left as it is. */ }
  }
}
let restoreScroll = null;
let restoreFocus = null;
let renderedView = null;   // which view the content currently shows, for honest refresh
function rememberLibraryNavigation(event) {
  if (!user) return;
  const target = event?.target?.closest?.('a') || document.activeElement;
  try {
    sessionStorage.setItem('artifact-library-navigation', JSON.stringify({
      userId: user.id, url: location.pathname + location.search, scrollY: window.scrollY, focus: libraryFocus(target),
    }));
  } catch { /* Browsing context is an optional per-tab convenience. */ }
}
function restoreLibraryNavigation() {
  try {
    const saved = JSON.parse(sessionStorage.getItem('artifact-library-navigation') || 'null');
    if (saved?.userId !== user.id || saved.url !== location.pathname + location.search) return;
    if (Number.isFinite(saved.scrollY) && saved.scrollY >= 0) restoreScroll = saved.scrollY;
    if (saved.focus && typeof saved.focus === 'object') restoreFocus = saved.focus;
  } catch { /* The URL still restores filters when storage is unavailable. */ }
}
window.addEventListener('pagehide', rememberLibraryNavigation);
let historyPositionFrame = 0;
function rememberHistoryPosition() {
  if (historyPositionFrame || !user || $('app').hidden || $('content').getAttribute('aria-busy') === 'true') return;
  const epoch = accountEpoch;
  historyPositionFrame = requestAnimationFrame(() => {
    historyPositionFrame = 0;
    if (epoch !== accountEpoch || !user || $('app').hidden || $('content').getAttribute('aria-busy') === 'true') return;
    rememberConfirmedPosition();
    history.replaceState({ ...history.state, libraryFocus: libraryFocus(), libraryScroll: window.scrollY }, '', location.href);
  });
}
window.addEventListener('scroll', rememberHistoryPosition, { passive: true });
document.addEventListener('focusin', rememberHistoryPosition);
document.addEventListener('click', e => {
  const anchor = e.target.closest('a');
  if (anchor?.origin === location.origin && anchor.pathname.startsWith('/v/')) rememberLibraryNavigation(e);
}, true);
const mine = item => (item.ownerId || 'instance-owner') === user?.id;
// Only what the access badge does not already say: when, and whose if not yours.
function meta(item) {
  return `Updated ${relativeDate(item.updatedAt)}${mine(item) ? '' : ` · ${item.ownerName || 'Instance owner'}`}`;
}
function starButton(item, className) {
  const b = node('button', { type: 'button', className });
  const paint = () => {
    b.textContent = item.starred ? '★' : '☆';
    b.setAttribute('aria-pressed', String(!!item.starred));
    b.ariaLabel = `${item.starred ? 'Unstar' : 'Star'} ${item.title || 'artifact'}`;
    b.title = item.starred ? 'Unstar' : 'Star';
  };
  paint();
  b.addEventListener('click', async () => {
    b.disabled = true;
    try {
      await api(`/api/artifacts/${encodeURIComponent(item.id)}/star`, { method: 'PUT', body: { starred: !item.starred } });
      item.starred = !item.starred;
      if (state.view === 'starred') { await loadPage(); return; }
      paint();
    } catch (err) { notify(err.message); }
    finally { b.disabled = false; }
  });
  return b;
}
// Previews are sandboxed static documents, loaded as a card comes within two
// screens of the viewport and unloaded again once it is further away, so a
// long list holds only the frames near the reader, on phones too.
let previewObserver;
function clearPreviews() {
  previewObserver?.disconnect();
  previewObserver = null;
  document.querySelectorAll('.artifact-preview iframe').forEach(frame => frame.remove());
}
function loadPreviews() {
  if ($('app').hidden) return;
  if (!previewObserver) previewObserver = new IntersectionObserver((entries, observer) => {
    if (observer !== previewObserver || $('app').hidden) return;
    for (const { target, isIntersecting } of entries) {
      const frame = target.querySelector('iframe');
      if (!isIntersecting) { frame?.remove(); continue; }
      if (frame || !target.isConnected) continue;
      const next = node('iframe', { title: 'Static artifact preview', tabIndex: -1, loading: 'lazy' });
      next.setAttribute('sandbox', '');
      next.setAttribute('aria-hidden', 'true');
      next.referrerPolicy = 'no-referrer';
      next.src = `/p/${encodeURIComponent(target.dataset.id)}`;
      target.prepend(next);
    }
  }, { rootMargin: '200% 0px' });
  document.querySelectorAll('.artifact-preview').forEach(el => previewObserver.observe(el));
}
window.addEventListener('pagehide', clearPreviews);
window.addEventListener('pageshow', e => { if (e.persisted) loadPreviews(); });
function renderArtifacts(items, inventory, append = false) {
  const selectable = state.view !== 'bin';
  if (!append) {
    lastSelectedIndex = -1;
    visibleManageableIds = selectable ? items.filter(i => i.canManage).map(i => i.id) : [];
    for (const id of [...selectedIds]) if (!visibleManageableIds.includes(id)) selectedIds.delete(id);
  } else if (selectable) {
    for (const item of items) if (item.canManage && !visibleManageableIds.includes(item.id)) visibleManageableIds.push(item.id);
  }
  if (append) {
    const rows = $('content').querySelector('.artifact-table tbody');
    if (rows && !inventory) { rows.append(...items.map(artifactTableRow)); renderBulkBar(); return; }
    const list = $('content').querySelector('.artifact-grid, .artifact-list');
    if (list) { list.append(...artifactEntries(items, inventory, list.classList.contains('artifact-grid'))); loadPreviews(); renderBulkBar(); return; }
  }
  if (!items.length && state.view === 'bin' && !state.q) {
    renderBulkBar();
    $('content').replaceChildren(empty('The recycle bin is empty', 'Deleted and expired artifacts you own appear here for 30 days, until you restore them or they are deleted for good.'));
    return;
  }
  if (!items.length && state.view === 'archived' && !state.q && !state.collection && !state.topics?.length && !state.project) {
    renderBulkBar();
    $('content').replaceChildren(empty('Nothing archived', 'Archived artifacts you own or can access will appear here. Creators can restore them from the artifact menu.'));
    return;
  }
  if (!items.length) {
    renderBulkBar();
    const filtered = !!state.q || !!state.collection || !!(state.topics && state.topics.length) || !!state.project || (inventory && (!!state.ownerId || state.status !== 'all' || state.expiry === 'soon')) || (state.view === 'activity' && state.kind !== 'all');
    // An empty search names the scope it searched and points at Archived, but
    // never claims a count of work the reader cannot see.
    const searchEmpty = !!state.q && !inventory;
    const scope = { mine: 'Created by me', shared: 'Shared with me', starred: 'Starred', archived: 'Archived' }[state.view] || 'every artifact you can open';
    const emptyBlock = empty(filtered ? 'No matching artifacts' : inventory ? 'No artifacts in this instance' : state.view === 'starred' ? 'Keep your favorites close' : 'Your shelf is ready',
      filtered ? (searchEmpty ? `Nothing in ${scope} matched. Search looks at titles and page content${state.view === 'archived' ? '.' : '; archived work is searched in Archived.'}` : 'Try a different search or clear your filters.') : inventory ? 'Artifacts published by members appear here, including private and archived work. Deleted and expired artifacts move to the recycle bin for 30 days.' : state.view === 'starred' ? 'Click the ☆ button on any artifact to star it.' : 'Publish an HTML page and the files it uses, or find work shared with you here.');
    $('content').replaceChildren(emptyBlock);
    if (searchEmpty && state.view !== 'archived') emptyBlock.append(searchEmptyNote());
    return;
  }
  const grid = !inventory && layout === 'grid';
  if (!inventory && !grid) {
    $('content').replaceChildren(artifactTable(items));
    renderBulkBar();
    return;
  }
  const list = node('div', { className: grid ? 'artifact-grid' : 'artifact-list', role: 'list' }, ...artifactEntries(items, inventory, grid));
  const headings = node('div', { className: `inventory-head${inventory ? ' inventory' : ''}`, ariaHidden: 'true' },
    ...(inventory ? ['Artifact', 'Owner', 'Visibility', 'Status', 'Updated', 'Expires', ''] : ['Artifact', 'Owner', 'Updated', '', '']).map(textContent => node('span', { textContent })));
  $('content').replaceChildren(...(grid ? [list] : [headings, list]));
  renderBulkBar();
  loadPreviews();
}
function chooseSort(sort) {
  state.sort = sort;
  sortChosen = true;
  resetPagination(); writeUrl(); loadPage();
}
function artifactTable(items) {
  const head = node('tr');
  if (state.view !== 'bin' && visibleManageableIds.length) {
    const thSel = node('th', { className: 'table-select-col' });
    thSel.setAttribute('scope', 'col');
    const allBox = node('input', { type: 'checkbox', className: 'row-select table-select-all', ariaLabel: 'Select all manageable artifacts on this page' });
    allBox.addEventListener('change', () => {
      for (const id of visibleManageableIds) {
        if (allBox.checked) selectedIds.add(id); else selectedIds.delete(id);
      }
      syncSelectionDom();
      renderBulkBar();
    });
    thSel.append(allBox);
    head.append(thSel);
  }
  for (const [label, sort] of [['Artifact', 'name'], ['Updated', 'recent'], ['Expires', 'expiry'], ['Shared to', null], ['Actions', null]]) {
    const th = node('th');
    th.setAttribute('scope', 'col');
    if (sort) {
      const active = state.sort === sort;
      const control = button(label, () => chooseSort(sort), 'table-sort');
      const indicator = node('span', { className: 'sort-indicator', ariaHidden: 'true', textContent: active ? (sort === 'recent' ? '↓' : '↑') : '↕' });
      control.append(indicator);
      control.setAttribute('aria-label', `${label}: sort by ${sort === 'name' ? 'name A to Z' : sort === 'recent' ? 'most recently updated' : 'expiration, soonest first, never last'}`);
      th.append(control);
      if (active) th.setAttribute('aria-sort', sort === 'recent' ? 'descending' : 'ascending');
    } else th.append(node('span', { className: label === 'Actions' ? 'sr-only' : '', textContent: label }));
    head.append(th);
  }
  const table = node('table', { className: 'artifact-table' }, node('thead', {}, head), node('tbody', {}, ...items.map(artifactTableRow)));
  table.setAttribute('aria-label', 'Artifacts');
  return node('div', { className: 'artifact-table-wrap' }, table);
}
function artifactTableRow(item) {
  const titleText = item.title || 'Untitled artifact';
  const title = binnedLink(node('a', { className: 'artifact-title', href: viewerUrl(item), ariaLabel: titleText }), item);
  title.dataset.libraryFocus = `artifact:${item.id}`;
  const icon = node('span', { className: 'artifact-icon', ariaHidden: 'true' });
  icon.innerHTML = iconSvg(resolveIcon(item.icon, item.title));
  title.append(node('span', { className: 'table-title-text' }, icon, titleText));
  const excerpt = compactSearchDetail(item);
  if (excerpt) {
    excerpt.id = `search-evidence-${encodeURIComponent(item.id)}`;
    title.setAttribute('aria-describedby', excerpt.id);
    title.append(excerpt);
  }
  const detail = button('Details', () => openArtifactDetails(item), 'artifact-details-button');
  detail.setAttribute('aria-label', `Search and date details for ${item.title || 'artifact'}`);
  const orgChips = orgChipsFor(item);
  const summary = node('div', { className: 'table-artifact' }, node('div', { className: 'table-title-line' }, title, detail), ...(orgChips ? [orgChips] : []));
  const cell = (label, className, ...children) => node('td', { className }, node('span', { className: 'mobile-cell-label', textContent: label }), ...children);
  const updated = node('time', { dateTime: item.updatedAt, textContent: relativeDate(item.updatedAt), title: `${dateTimeText(item.updatedAt)} (${timeZoneName()})` });
  const expiry = item.purgeAt ? node('time', { dateTime: item.purgeAt, textContent: `Deleted ${expiryLabel(item.purgeAt)}`, title: `Deleted for good ${dateTimeText(item.purgeAt)} (${timeZoneName()})` }) : item.expiresAt ? node('time', { className: expirySoon(item.expiresAt) ? 'is-near-deadline' : '', dateTime: item.expiresAt, textContent: expiryLabel(item.expiresAt), title: `${dateTimeText(item.expiresAt)} (${timeZoneName()})` }) : node('span', { textContent: 'Never' });
  const menu = button('⋯', () => openManage(item), 'icon-button artifact-menu');
  menu.setAttribute('aria-label', `${item.canManage ? 'Manage' : 'Details for'} ${item.title || 'artifact'}`);
  const selectCells = [];
  if (state.view !== 'bin' && visibleManageableIds.length) {
    const tdSel = node('td', { className: 'table-select-cell' });
    if (item.canManage) {
      const box = node('input', { type: 'checkbox', className: 'row-select', checked: selectedIds.has(item.id), ariaLabel: `Select ${item.title || 'artifact'}` });
      box.dataset.artifactId = item.id;
      box.addEventListener('click', e => toggleSelect(item.id, box.checked, e.shiftKey));
      tdSel.append(box);
    }
    selectCells.push(tdSel);
  }
  return node('tr', { className: `library-row${item.archived ? ' is-archived' : ''}${selectedIds.has(item.id) ? ' is-selected' : ''}` },
    ...selectCells,
    node('td', { className: 'table-artifact-cell' }, summary), cell('Updated', 'table-updated', updated), cell('Expires', 'table-expires', expiry),
    cell('Shared to', 'table-sharing', sharingSummary(item)),
    node('td', { className: 'table-actions' }, node('div', { className: 'table-action-buttons' }, starButton(item, 'row-star'), menu)));
}
function compactSearchDetail(item) {
  if (!item.search) return null;
  const detail = node('div', { className: 'compact-search' });
  const parts = snippetParts(item.search.snippet);
  if (parts.length) {
    const excerpt = node('p', { className: 'search-excerpt' });
    for (const part of parts) excerpt.append(part.match ? node('mark', { textContent: part.text }) : document.createTextNode(part.text));
    detail.append(excerpt);
  }
  const notes = [termsNote(item.search), statusNote(item.searchIndex)].filter(Boolean);
  if (notes.length) detail.append(node('p', { className: 'search-facts tiny', textContent: notes.join(' · ') }));
  return detail;
}
function sharingSummary(item) {
  if (!item.canManage || !item.sharingSummary) return node('span', { className: 'own-access', textContent: item.permission === 'write' ? 'Can edit' : 'Can view' });
  const { activeCount, pendingCount, people } = item.sharingSummary;
  const names = people.slice(0, Math.min(3, activeCount));
  const summary = button('', () => openSharing(item), 'sharing-summary');
  summary.setAttribute('aria-label', `Manage access for ${item.title || 'artifact'}: ${activeCount} active${names.length ? ` (${names.join(', ')})` : ''}${pendingCount ? `, ${pendingCount} pending` : ''}`);
  const stack = node('span', { className: 'sharing-avatars', ariaHidden: 'true' });
  for (const name of names) stack.append(node('span', { className: 'sharing-avatar', textContent: initials(name) }));
  const remaining = Math.max(0, activeCount - names.length);
  if (remaining) stack.append(node('span', { className: 'sharing-more', textContent: `+${remaining}` }));
  summary.append(stack);
  if (!activeCount) summary.append(node('span', { textContent: pendingCount ? 'No active grants' : 'No named grants' }));
  if (pendingCount) summary.append(node('span', { className: 'sharing-pending', textContent: `${pendingCount} pending` }));
  return summary;
}
function openArtifactDetails(item) {
  const details = node('dl', { className: 'details-grid' });
  for (const [label, value] of [['Owner', mine(item) ? 'You' : item.ownerName || 'Instance owner'],
    ['Updated', exactDateText(item.updatedAt)], ['Created', exactDateText(item.createdAt)],
    ['Expires', item.expiresAt ? exactDateText(item.expiresAt) : 'Never expires']]) {
    details.append(node('dt', { textContent: label }), node('dd', { textContent: value }));
  }
  const search = searchDetailFor(item, true);
  openDialog(`Details for ${item.title || 'artifact'}`, details, ...(search ? [search] : []));
}
function expirationSummary(item, prefix = true) {
  if (!item.expiresAt) return 'Never expires';
  if (new Date(item.expiresAt).getTime() <= Date.now()) return 'Expired — refresh to update';
  return `${prefix ? 'Expires ' : ''}${dateTimeText(item.expiresAt)}`;
}
// A search hit's excerpt, reason, and any index caveat, rendered only from
// text nodes. Nothing from the page source is ever interpreted as HTML.
function searchDetailFor(item, full = false) {
  const search = item.search && typeof item.search === 'object' ? item.search : null;
  // Index state is only news beside a search result; the plain shelf says
  // nothing about it.
  if (!search) return null;
  const index = item.searchIndex && typeof item.searchIndex === 'object' ? item.searchIndex : null;
  const reason = matchReason(search, item.title);
  const terms = termsNote(search);
  const status = statusNote(index);
  const parts = search.snippet ? snippetParts(search.snippet) : [];
  if (!parts.length && !reason && !terms && !status) return null;
  const detail = node('div', { className: `search-detail${full ? ' full-search-detail' : ''}` });
  if (parts.length) {
    const excerpt = node('p', { className: 'search-excerpt' });
    for (const part of parts) {
      excerpt.append(part.match ? node('mark', { textContent: part.text }) : document.createTextNode(part.text));
    }
    const path = full && typeof search.snippet.path === 'string' && search.snippet.path ? search.snippet.path : snippetPath(search.snippet);
    detail.append(excerpt, node('p', { className: 'search-path tiny', textContent: path }));
  }
  const notes = [reason, terms, status].filter(Boolean);
  if (notes.length) detail.append(node('p', { className: 'search-facts tiny', textContent: notes.join(' · ') }));
  if (full && Array.isArray(search.matchedTerms)) detail.append(node('p', { className: 'search-terms tiny', textContent: `Matched words: ${search.matchedTerms.join(', ') || 'None'}` }));
  return detail;
}
function artifactEntries(items, inventory, grid) {
  const out = [];
  const cell = (label, className, ...content) => node('span', { className: `cell ${className}` }, node('span', { className: 'sr-only', textContent: label }), ...content);
  const chip = (text, kind) => node('span', { className: `chip ${kind}`, textContent: text });
  for (const item of items) {
    const title = binnedLink(node('a', { className: 'artifact-title', href: viewerUrl(item), title: item.title, textContent: item.title || 'Untitled artifact' }), item);
    title.dataset.libraryFocus = `artifact:${item.id}`;
    const icon = node('span', { className: 'artifact-icon', ariaHidden: 'true' });
    icon.innerHTML = iconSvg(resolveIcon(item.icon, item.title));
    title.prepend(icon);
    const badge = node('span', { className: 'access-badge', textContent: item.accessLabel });
    // The list's quiet rows show a subtitle: owner when it is not yours, then
    // status. The accessible cells below still carry the full columns.
    const subtitle = inventory
      ? `${mine(item) ? 'You' : item.ownerName || 'Instance owner'} · ${item.visibility === 'shared' ? 'Shared' : 'Private'} · ${item.archived ? 'Archived' : 'Active'}`
      : meta(item);
    // The inventory is about everyone's work; the reader's own access is beside the point there.
    const orgChips = orgChipsFor(item);
    const summary = node('div', {}, title, node('div', { className: 'shelf-meta' }, inventory ? null : badge,
      node('span', { className: 'artifact-meta', title: subtitle, textContent: subtitle })), ...(orgChips ? [orgChips] : []));
    if (inventory) summary.append(node('div', { className: 'inventory-mobile' },
      node('span', { textContent: `${mine(item) ? 'You' : item.ownerName || 'Instance owner'} · ${item.visibility === 'shared' ? 'Shared' : 'Private'} · ${item.archived ? 'Archived' : 'Active'}` }),
      node('span', { className: 'inventory-expiration', textContent: expirationSummary(item) })));
    // Where this result was found, how much of the query it satisfied, and
    // anything honest to say about its index state. All of it is text: the
    // excerpt is assembled from textContent and <mark>, never from markup.
    // In a row it follows the title; in a card it sits under the summary row.
    const searchDetail = searchDetailFor(item);
    if (searchDetail && !grid) summary.append(searchDetail);
    const menu = button('⋯', () => openManage(item), 'icon-button artifact-menu');
    menu.setAttribute('aria-label', `${item.canManage ? 'Manage' : 'Details for'} ${item.title || 'artifact'}`);
    const entry = node('article', { className: `${grid ? 'artifact-card' : `artifact-row${inventory ? ' inventory-row' : ''}${item.archived ? ' is-archived' : ''}`}${selectedIds.has(item.id) ? ' is-selected' : ''}`, role: 'listitem' });
    if (grid) {
      const preview = binnedLink(node('a', { className: 'artifact-preview', href: viewerUrl(item), tabIndex: -1, ariaHidden: 'true' }), item);
      preview.dataset.id = item.id;
      const cardActions = node('div', { className: 'card-actions' });
      if (state.view !== 'bin' && item.canManage) {
        const box = node('input', { type: 'checkbox', className: 'row-select', checked: selectedIds.has(item.id), ariaLabel: `Select ${item.title || 'artifact'}` });
        box.dataset.artifactId = item.id;
        box.addEventListener('click', e => toggleSelect(item.id, box.checked, e.shiftKey));
        cardActions.append(box);
      }
      cardActions.append(starButton(item, 'icon-button star-button'), menu);
      entry.append(preview, node('div', { className: 'artifact-summary' }, summary, cardActions));
      if (searchDetail) entry.append(searchDetail);
    } else {
      entry.append(summary, cell('Owner: ', 'owner-cell', mine(item) ? 'You' : item.ownerName || 'Instance owner'));
      if (inventory) {
        entry.append(cell('Visibility: ', 'visibility-cell', chip(item.visibility === 'shared' ? 'Shared' : 'Private', item.visibility === 'shared' ? 'shared' : 'private')),
          cell('Status: ', 'status-cell', chip(item.archived ? 'Archived' : 'Active', item.archived ? 'archived' : 'active')));
      }
      entry.append(cell('Updated: ', 'time-cell', relativeDate(item.updatedAt)));
      if (inventory) entry.append(cell('Expires: ', 'expiry-cell', item.expiresAt
        ? node('time', { dateTime: item.expiresAt, title: `${dateTimeText(item.expiresAt)} (${timeZoneName()})`, textContent: expirationSummary(item, false) })
        : 'Never expires'));
      if (!inventory) entry.append(starButton(item, 'row-star'));
      entry.append(menu);
    }
    out.push(entry);
  }
  return out;
}

const modals = createLibraryModals({
  api,
  getUser: () => user,
  getEpoch: () => accountEpoch,
  getCollections: () => libraryCollections,
  getTopics: () => libraryTopics,
  mine,
  viewerUrl,
  loadPage,
  loadRecent,
  loadPeople,
  setOptions,
  clearStaleList: () => {
    // A transfer or revocation can invalidate a row without changing accounts.
    // Discard the old summaries now, even if refreshing the list later fails.
    $('content').replaceChildren();
    recentItems = [];
    renderRecent();
    void loadPage();
    void loadRecent(true);
  },
  notify,
  onPublished: () => {
    state.view = 'mine';
    state.q = '';
    state.sort = state.sort === 'relevance' ? 'recent' : state.sort;
    sortChosen = false;
    resetPagination();
    writeUrl();
  },
  onOrganized: () => {
    selectedIds.clear();
    lastSelectedIndex = -1;
    renderBulkBar();
  },
});
const { openDialog, closeDialog, confirmAction, openManage, openOrganize, openBulkOrganize, openSharing, openSuspend, openInvite, openUpload, openCreateCredential } = modals;

const adminViews = createAdminViews({
  api,
  getUser: () => user,
  getState: () => state,
  getNextCursor: () => nextCursor,
  getActivityEvents: () => activityEvents,
  viewerUrl,
  loadPage,
  notify,
  openDialog,
  confirmAction,
  openSuspend,
  resetPagination,
  writeUrl,
  KIND_LABELS,
});
const { renderPublications, openPublicationCleanup, renderPeople, renderActivity, renderCredentials } = adminViews;

async function main() {
  try {
    // A new invitation link may be for a different user than the current cookie.
    // Always require its explicit Continue action rather than bypassing it.
    if (loginToken) return showLogin();
    const session = await api('/api/session');
    user = session.user;
    quarryOrigin = session.quarryOrigin || '';
    adoptAccount(user);
    // Already signed in: /login?returnTo=… goes straight to where it pointed,
    // whether that is a library view or one artifact. Ask for nothing.
    if (user && location.pathname === '/login') {
      const destination = loginDestination();
      if (destinationIsArtifact(destination)) { location.replace(destination); return; }
      history.replaceState(null, '', destination);
      state = readState();
      syncSortChosen();
      return showApp();
    }
    if (!user) { rememberLoginReturn(); return showLogin(); }
    await showApp();
  } catch (err) {
    if (err.name === 'AbortError') return;
    $('boot').hidden = true;
    showLogin();
    message('login-feedback', 'Could not check whether you are signed in. Reload the page to try again.', 'error');
  }
}
main();
