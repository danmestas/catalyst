// clean.js — opens /c/<id>#<cleanToken>: renders the latest version in a
// full-viewport sandboxed iframe with no application chrome, no history,
// no comments, and no window.artifact runtime.

import { Artifact } from './client.js';
import { setArtifactFavicon, resolveIcon } from './icons.js';
import { COPY_MAX_BYTES, COPY_PRINT_CSS, pageRenderedCopy, prepareRenderedCopy, printRenderedCopy } from './rendered-copy.js';
import { artifactNavigationTarget, pageArtifactLinks, pageUrlWith } from './artifact-links.js';
import { buildSandboxDocument, fetchTextBlobs, htmlPagesOf, selectEntry } from './sandbox-doc.js';

const $ = id => document.getElementById(id);
const NONCE = document.querySelector('meta[name="artifact-nonce"]')?.content ?? '';
const enc = new TextEncoder();

let frameUrl = '';
let frameReady = false;
let shown = null;
let infoDoc = null;
let currentToken = '';
let currentPage = new URLSearchParams(location.search).get('page') || '';
let pendingPageHash = '';
let renders = 0;
let printBusy = false;
const pendingPrint = new Map();

function fail(message = 'This page is unavailable.') {
  $('ring').hidden = true;
  $('msg').textContent = message;
  $('msg').className = 'err';
  $('shell').hidden = false;
  $('frame').style.display = 'none';
}

function captureForPrint() {
  const frame = $('frame');
  if (!frameReady || !frame.contentWindow) return Promise.reject(new Error('Page not ready'));
  const request = crypto.randomUUID();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { pendingPrint.delete(request); reject(new Error('Print capture timed out')); }, 15000);
    pendingPrint.set(request, { resolve, reject, timer });
    frame.contentWindow.postMessage({ __artifactRenderedCopy: 1, render: renders, request }, '*');
  });
}

addEventListener('message', event => {
  const d = event.data;
  if (event.source !== $('frame')?.contentWindow || !d) return;
  if (d.__artifactRenderedCopy === 1 && d.render === renders) {
    const req = pendingPrint.get(d.request);
    if (!req) return;
    pendingPrint.delete(d.request);
    clearTimeout(req.timer);
    if (typeof d.error === 'string') { req.reject(new Error(d.error)); return; }
    if (typeof d.html !== 'string' || enc.encode(d.html).byteLength > COPY_MAX_BYTES) {
      req.reject(new Error('Document too large to print'));
      return;
    }
    req.resolve(d.html);
  } else if (d.__artifactCopyShortcut === 1 && d.render === renders && d.action === 'print' && navigator.userActivation.isActive) {
    printDocument();
  } else if (d.__artifactNavigate === 1 && d.render === renders && navigator.userActivation.isActive) {
    const target = artifactNavigationTarget(d.href, location.origin);
    if (!target) return;
    if (window.self !== window.top && new URL(target).pathname.startsWith('/v/')) {
      window.open(target, '_blank', 'noopener,noreferrer');
      return;
    }
    location.assign(target);
  } else if (d.__artifactPage === 1 && d.render === renders && navigator.userActivation.isActive && shown && infoDoc) {
    const names = Object.keys(shown.files);
    const htmlPages = htmlPagesOf(names);
    if (typeof d.page !== 'string' || !htmlPages.includes(d.page)) return;
    const defaultEntry = selectEntry(names);
    currentPage = d.page;
    pendingPageHash = typeof d.hash === 'string' && d.hash.startsWith('#') ? d.hash : '';
    history.pushState({ page: currentPage }, '', pageUrlWith(location.href, currentPage, defaultEntry));
    render(infoDoc, shown).catch(() => fail());
  }
});

async function printDocument() {
  if (printBusy || !shown || !frameReady) return;
  printBusy = true;
  try {
    const source = await captureForPrint();
    const copy = await prepareRenderedCopy(source, { origin: location.origin, blobs: shown.blobs, nonce: NONCE, omit: [currentToken] });
    const url = URL.createObjectURL(new Blob([copy.html], { type: 'text/html;charset=utf-8' }));
    await printRenderedCopy(url);
  } catch {
    // Keep the clean view untouched if capture or print fails.
  } finally {
    printBusy = false;
  }
}

addEventListener('keydown', event => {
  if (!event.isTrusted || !(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey) return;
  if (event.key.toLowerCase() !== 'p' || !shown || !frameReady) return;
  event.preventDefault();
  if (!event.repeat) printDocument();
}, true);

async function render(info, bundle) {
  const run = ++renders;
  const names = Object.keys(bundle.files);
  const htmlPages = htmlPagesOf(names);
  const defaultEntry = selectEntry(names);
  const entry = selectEntry(names, currentPage);
  if (!entry) throw new Error('This page is unavailable.');
  if (currentPage && currentPage !== entry) {
    currentPage = entry;
    history.replaceState(history.state, '', pageUrlWith(location.href, entry, defaultEntry));
  } else {
    currentPage = entry;
  }
  const initialHash = pendingPageHash;
  pendingPageHash = '';

  const built = await buildSandboxDocument({
    bundle,
    entry,
    origin: location.origin,
    nonce: NONCE,
    printCss: COPY_PRINT_CSS,
    injectedScript: `(${pageRenderedCopy})(${run}, false);\n(${pageArtifactLinks})(${JSON.stringify(location.origin)}, ${run}, ${JSON.stringify(entry)}, ${JSON.stringify(htmlPages)}, ${JSON.stringify(initialHash)});`,
    isStale: () => run !== renders,
  });
  if (!built) return;

  if (frameUrl) URL.revokeObjectURL(frameUrl);
  frameUrl = URL.createObjectURL(new Blob([built.html], { type: 'text/html' }));
  const frame = $('frame');
  frameReady = false;
  frame.onload = () => {
    $('shell').hidden = true;
    frame.style.display = 'block';
    frameReady = true;
  };
  frame.src = frameUrl;
  document.title = built.title || info.title || 'Artifact';
}

async function main() {
  const m = /^\/c\/([A-Za-z0-9_-]{1,64})$/.exec(location.pathname);
  const rawHash = location.hash.replace(/^#/, '');
  // Clean links carry only a 64-hex clean token, never an @<check-in> pin.
  if (!m || !NONCE || !/^[0-9a-f]{64}$/.test(rawHash)) return fail();
  currentToken = rawHash;
  const art = new Artifact(location.origin, m[1], currentToken);
  try {
    const info = await art.info();
    // Reject non-clean tokens on /c/: only the server-enforced clean capability renders here.
    if (info.role !== 'clean') return fail();
    infoDoc = info;
    setArtifactFavicon(resolveIcon(info.icon, info.title));
    const bundle = await art.bundle();
    await fetchTextBlobs(art, bundle);
    shown = bundle;
    await render(info, bundle);
  } catch {
    fail();
  }
}

addEventListener('popstate', () => {
  if (!shown || !infoDoc) return;
  const next = new URLSearchParams(location.search).get('page') || '';
  const target = selectEntry(Object.keys(shown.files), next);
  if (target && target !== currentPage) {
    currentPage = target;
    pendingPageHash = '';
    render(infoDoc, shown).catch(() => fail());
  }
});
addEventListener('hashchange', () => location.reload());
main();
