// sandbox-doc.js — shared HTML/asset bundle rendering pipeline for both the
// full viewer (/v/) and the chromeless clean shell (/c/).
//
// Artifacts render inside a sandboxed blob: iframe with an opaque origin, so
// local scripts and stylesheets are inlined, local assets resolve to signed
// /b/ blob URLs or data: URLs, Pikchr blocks render to SVG, house fonts are
// embedded, and only inline scripts/styles receive the per-response CSP nonce.

import { renderDiagrams } from './diagrams.js';
import { embedFonts } from './fonts.js';
import { rewriteArtifactLinks } from './artifact-links.js';

const enc = new TextEncoder();
const dec = new TextDecoder();

export const INLINED_BLOB = /\.(css|m?js|html?|json|svg|txt|md)$/i;
export const HTML_FILE = /\.html?$/i;

export const MIME = {
  html: 'text/html', htm: 'text/html', css: 'text/css', js: 'text/javascript', mjs: 'text/javascript',
  json: 'application/json', svg: 'image/svg+xml', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg',
  gif: 'image/gif', webp: 'image/webp', avif: 'image/avif', ico: 'image/x-icon',
  woff: 'font/woff', woff2: 'font/woff2', ttf: 'font/ttf', otf: 'font/otf',
  mp3: 'audio/mpeg', ogg: 'audio/ogg', wav: 'audio/wav', mp4: 'video/mp4', webm: 'video/webm',
  pdf: 'application/pdf', txt: 'text/plain', csv: 'text/csv', md: 'text/markdown', wasm: 'application/wasm',
};

export const mimeOf = name => MIME[name.split('.').pop().toLowerCase()] ?? 'application/octet-stream';

/** Resolve a relative `ref` from repo file `from`, or null for external/fragment/invalid refs. */
export function resolvePath(ref, from) {
  if (!ref || /^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(ref)) return null;
  const cleanRef = ref.split('#')[0].split('?')[0];
  if (!cleanRef) return null;
  const url = new URL(cleanRef, 'https://repo.invalid/' + from);
  return decodeURIComponent(url.pathname.slice(1));
}

export function htmlPagesOf(names) {
  return names.filter(n => HTML_FILE.test(n));
}

/** Pick the requested HTML page if present in `names`, else index.html, else first .html/.htm file. */
export function selectEntry(names, requested = '') {
  if (requested && HTML_FILE.test(requested) && names.includes(requested)) return requested;
  return names.includes('index.html') ? 'index.html' : names.find(n => HTML_FILE.test(n)) ?? null;
}

/** Fetch text/inlinable files stored as R2 blobs into `bundle.files`. */
export async function fetchTextBlobs(art, bundle) {
  const text = Object.entries(bundle.blobs ?? {}).filter(([path]) => INLINED_BLOB.test(path));
  await Promise.all(text.map(async ([path, entry]) => {
    bundle.files[path] = await art.blob(entry);
    delete bundle.blobs[path];
  }));
}

/**
 * Build the self-contained HTML string for the sandboxed iframe.
 * Returns null if `isStale()` turns true while async diagram/font passes run.
 */
export async function buildSandboxDocument({
  bundle,
  entry,
  origin,
  nonce,
  printCss = '',
  injectedScript = '',
  isStale = null,
}) {
  const names = Object.keys(bundle.files);
  const bytes = name => bundle.files[name];
  const text = name => dec.decode(bytes(name));
  const inRepo = (ref, from) => {
    const path = resolvePath(ref, from);
    return path != null && path !== entry && names.includes(path) ? path : null;
  };
  const dataUrls = new Map();
  const dataUrl = path => {
    const blob = bundle.blobs?.[path];
    if (blob) return new URL(blob.url, origin).href;
    if (!dataUrls.has(path)) {
      const data = path.endsWith('.css') ? enc.encode(css(path)) : bytes(path);
      let bin = '';
      for (let i = 0; i < data.length; i += 0x8000) bin += String.fromCharCode(...data.subarray(i, i + 0x8000));
      dataUrls.set(path, `data:${mimeOf(path)};base64,${btoa(bin)}`);
    }
    return dataUrls.get(path);
  };
  const urls = (cssText, from) => cssText.replace(/url\(\s*(['"]?)([^'")]+)\1\s*\)/g,
    (m, q, ref) => { const p = inRepo(ref, from); return p ? `url("${dataUrl(p)}")` : m; });
  const css = path => urls(text(path), path);

  const doc = new DOMParser().parseFromString(text(entry), 'text/html');
  for (const el of doc.querySelectorAll('script[src]')) {
    const path = inRepo(el.getAttribute('src'), entry);
    if (!path) continue;
    el.removeAttribute('src');
    el.textContent = text(path).replace(/<\/script/gi, '<\\/script');
  }
  for (const el of doc.querySelectorAll('link[rel~="stylesheet"][href]')) {
    const path = inRepo(el.getAttribute('href'), entry);
    if (!path) continue;
    const style = doc.createElement('style');
    style.setAttribute('nonce', nonce);
    if (el.media) style.media = el.media;
    style.textContent = css(path).replace(/<\/style/gi, '<\\/style');
    el.replaceWith(style);
  }
  for (const el of doc.querySelectorAll('[src], link[href]')) {
    const attr = el.hasAttribute('src') ? 'src' : 'href';
    const path = inRepo(el.getAttribute(attr), entry);
    if (path) el.setAttribute(attr, dataUrl(path));
  }
  for (const el of doc.querySelectorAll('style')) el.textContent = urls(el.textContent, entry);
  for (const el of doc.querySelectorAll('[style]')) el.setAttribute('style', urls(el.getAttribute('style'), entry));

  rewriteArtifactLinks(doc, origin);
  await renderDiagrams(doc, nonce);
  await embedFonts(doc, nonce);
  if (isStale?.()) return null;

  // Only inline content receives the CSP nonce; unresolved external tags stay un-nonced.
  for (const el of doc.querySelectorAll('script[src], link[rel~="stylesheet"]')) el.removeAttribute('nonce');
  for (const el of doc.querySelectorAll('script:not([src]), style')) el.setAttribute('nonce', nonce);

  if (printCss) {
    const printStyle = doc.createElement('style');
    printStyle.setAttribute('nonce', nonce);
    printStyle.textContent = printCss;
    doc.head.append(printStyle);
  }
  if (injectedScript) {
    const script = doc.createElement('script');
    script.setAttribute('nonce', nonce);
    script.textContent = injectedScript;
    doc.head.prepend(script);
  }

  return {
    html: '<!DOCTYPE html>\n' + doc.documentElement.outerHTML,
    title: doc.title,
    entry,
  };
}
