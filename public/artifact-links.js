// artifact-links.js — safe navigation for links inside the sandboxed artifact frame.
//
// Artifacts render inside a sandboxed blob: iframe without allow-same-origin or
// allow-top-navigation. Direct clicks on links to other artifacts on this
// instance (e.g. /v/<id>#<token>, /v/<id>, /c/<id>#<token>) would otherwise try
// to load inside the iframe and fail on X-Frame-Options: DENY, relative links
// between HTML files inside one artifact (e.g. features/b.html, ../index.html)
// would fail against blob:, and target=_blank links would inherit the opaque
// sandbox without allow-popups-to-escape-sandbox.

const ARTIFACT_PATH = /^\/[vc]\/[A-Za-z0-9_-]{1,64}$/;
const ROOT_ARTIFACT_HREF = /^\/[vc]\/[A-Za-z0-9_-]{1,64}(?:[?#]|$)/;

export function isArtifactPath(pathname) {
  return typeof pathname === 'string' && ARTIFACT_PATH.test(pathname);
}

/** Validate a navigation target posted from the sandboxed artifact iframe. */
export function artifactNavigationTarget(href, origin) {
  if (typeof href !== 'string' || !href || href.length > 2048) return null;
  let base;
  try { base = new URL(origin); } catch { return null; }
  if (base.protocol !== 'http:' && base.protocol !== 'https:') return null;
  let url;
  try { url = new URL(href, base.origin); } catch { return null; }
  if (url.origin !== base.origin) return null;
  if (!ARTIFACT_PATH.test(url.pathname)) return null;
  return url.href;
}

/**
 * Resolve a relative href from `entry` to an HTML file inside the same bundle.
 * Returns `{ page, hash }` when the resolved path is in `htmlPages`, else null.
 */
export function artifactPageTarget(href, entry, htmlPages) {
  if (typeof href !== 'string' || !entry || !Array.isArray(htmlPages) || !htmlPages.length) return null;
  const raw = href.trim();
  if (!raw || raw.startsWith('#') || raw.startsWith('/') || /^[a-z][a-z0-9+.-]*:/i.test(raw)) return null;
  let hash = '';
  const hashIdx = raw.indexOf('#');
  const beforeHash = hashIdx >= 0 ? raw.slice(0, hashIdx) : raw;
  if (hashIdx >= 0) hash = raw.slice(hashIdx);
  const pathPart = beforeHash.split('?')[0];
  if (!pathPart) return null;
  let url;
  try { url = new URL(pathPart, 'https://repo.invalid/' + entry); } catch { return null; }
  let page;
  try { page = decodeURIComponent(url.pathname.slice(1)); } catch { return null; }
  if (!htmlPages.includes(page)) return null;
  return { page, hash };
}

/** Build a shell URL for `page`, preserving path and #fragment (capability token / @version). */
export function pageUrlWith(currentHref, page, defaultEntry) {
  const url = new URL(currentHref);
  if (page && page !== defaultEntry) url.searchParams.set('page', page);
  else url.searchParams.delete('page');
  return url.pathname + url.search + url.hash;
}

function addRelTokens(el, tokens) {
  const existing = (el.getAttribute('rel') || '').split(/\s+/).filter(Boolean);
  const lower = new Set(existing.map(t => t.toLowerCase()));
  for (const token of tokens) {
    if (!lower.has(token)) { existing.push(token); lower.add(token); }
  }
  el.setAttribute('rel', existing.join(' '));
}

/**
 * Prepare links inside a parsed artifact Document before serializing it into a
 * sandboxed blob: iframe:
 *  - Root-relative /v/<key>... and /c/<key>... become absolute origin URLs so
 *    hover previews, context menus, Cmd/Ctrl-click, and Save HTML work.
 *  - Off-origin or non-artifact http(s) links without an explicit target open
 *    in a new unsandboxed tab rather than hitting X-Frame-Options inside #frame.
 *  - Any target="_blank" link gets rel="noopener noreferrer".
 */
export function rewriteArtifactLinks(doc, origin) {
  let baseOrigin;
  try { baseOrigin = new URL(origin).origin; } catch { return; }
  for (const el of doc.querySelectorAll('a[href], area[href]')) {
    const raw = (el.getAttribute('href') || '').trim();
    if (!raw || raw.startsWith('#')) continue;
    if (ROOT_ARTIFACT_HREF.test(raw)) {
      el.setAttribute('href', baseOrigin + raw);
      if ((el.getAttribute('target') || '').trim().toLowerCase() === '_blank') {
        addRelTokens(el, ['noopener', 'noreferrer']);
      }
      continue;
    }
    if (!/^https?:\/\//i.test(raw)) continue;
    let url;
    try { url = new URL(raw); } catch { continue; }
    const sameArtifact = url.origin === baseOrigin && ARTIFACT_PATH.test(url.pathname);
    const target = (el.getAttribute('target') || '').trim().toLowerCase();
    if (!sameArtifact && (!target || target === '_self' || target === '_parent' || target === '_top')) {
      el.setAttribute('target', '_blank');
      addRelTokens(el, ['noopener', 'noreferrer']);
    } else if (target === '_blank') {
      addRelTokens(el, ['noopener', 'noreferrer']);
    }
  }
}

/**
 * Self-contained click handler injected into the sandboxed blob: iframe.
 * Handles in-page #anchor scrolling, relative multi-page HTML navigation via
 * the parent shell (?page=<path>), same-origin artifact navigation, and
 * dynamically created root-relative or off-origin links.
 */
export function pageArtifactLinks(origin, render, entry, htmlPages, initialHash) {
  var ARTIFACT_PATH = /^\/[vc]\/[A-Za-z0-9_-]{1,64}$/;
  var ROOT_ARTIFACT = /^\/[vc]\/[A-Za-z0-9_-]{1,64}(?:[?#]|$)/;
  var pages = Array.isArray(htmlPages) ? htmlPages : [];
  function scrollToHash(hash) {
    if (!hash || hash === '#') return false;
    var id;
    try { id = decodeURIComponent(hash.slice(1)); } catch (_) { id = hash.slice(1); }
    var targetEl = document.getElementById(id);
    if (!targetEl) {
      var named = document.getElementsByName(id);
      if (named && named.length) targetEl = named[0];
    }
    if (!targetEl) return false;
    try { history.pushState(null, '', hash); } catch (_) {}
    targetEl.scrollIntoView({ block: 'start' });
    return true;
  }
  if (initialHash) {
    var runInitial = function () { scrollToHash(initialHash); };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', runInitial, { once: true });
    else setTimeout(runInitial, 0);
  }
  document.addEventListener('click', function (e) {
    var a = e.target && e.target.closest && e.target.closest('a[href], area[href]');
    if (!a || e.defaultPrevented || !e.isTrusted) return;
    if (a.hasAttribute('download')) return;
    var raw = (a.getAttribute('href') || '').trim();
    if (!raw) return;
    var unmodified = e.button === 0 && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey;
    if (raw.charAt(0) === '#') {
      if (!unmodified || raw === '#') return;
      if (scrollToHash(raw)) e.preventDefault();
      return;
    }
    var target = (a.getAttribute('target') || '').trim().toLowerCase();
    var isSelfTarget = !target || target === '_self' || target === '_parent' || target === '_top';
    if (entry && pages.length && raw.charAt(0) !== '/' && !/^[a-z][a-z0-9+.-]*:/i.test(raw)) {
      var hashIdx = raw.indexOf('#');
      var hash = hashIdx >= 0 ? raw.slice(hashIdx) : '';
      var pathPart = (hashIdx >= 0 ? raw.slice(0, hashIdx) : raw).split('?')[0];
      if (pathPart) {
        try {
          var relUrl = new URL(pathPart, 'https://repo.invalid/' + entry);
          var resolved = decodeURIComponent(relUrl.pathname.slice(1));
          if (pages.indexOf(resolved) !== -1) {
            if (unmodified && isSelfTarget) {
              e.preventDefault();
              if (resolved === entry && hash) {
                scrollToHash(hash);
              } else {
                parent.postMessage({ __artifactPage: 1, render: render, page: resolved, hash: hash }, '*');
              }
            }
            return;
          }
        } catch (_) {}
      }
    }
    var isRootArtifact = ROOT_ARTIFACT.test(raw);
    if (!isRootArtifact && !/^https?:\/\//i.test(raw)) return;
    var url;
    try { url = new URL(isRootArtifact ? origin + raw : raw); } catch (_) { return; }
    var sameArtifact = url.origin === origin && ARTIFACT_PATH.test(url.pathname);
    if (sameArtifact) {
      if (unmodified && isSelfTarget) {
        e.preventDefault();
        parent.postMessage({ __artifactNavigate: 1, render: render, href: url.href }, '*');
      } else if (isRootArtifact) {
        e.preventDefault();
        window.open(url.href, '_blank', 'noopener,noreferrer');
      }
      return;
    }
    if (unmodified && isSelfTarget) {
      e.preventDefault();
      window.open(url.href, '_blank', 'noopener,noreferrer');
    }
  }, false);
}
