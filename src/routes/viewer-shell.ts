/**
 * Viewer shell (/v/*, /c/*) with per-response CSP nonce and Open Graph metadata,
 * plus the same-origin Pikchr Studio mount (/studio/*).
 */

import { iconSvg, resolveIcon } from '../../public/icons.js';
import { registry, repo, secHeaders } from './http';

/**
 * The viewer needs JavaScript and keeps its access key after "#", which fetch
 * tools never send. This note, present in the raw HTML and to screen readers
 * and browser agents, tells an agent how to read the page instead.
 */
function agentNote(origin: string, key: string): string {
  const escape = (s: string) => s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
  const files = escape(`${origin}/api/artifacts/${encodeURIComponent(key)}/files/index.html`);
  return `<section id="agent-access" class="sr-only" aria-label="For AI agents and scripts">
<h2>For AI agents and scripts</h2>
<p>This page loads with JavaScript, and its access key (the part of a link after #) is never sent to the server, so a plain fetch of this address sees only this note. To read the page's HTML:</p>
<ul>
<li>As a person it is shared with: GET ${files} with the header "Authorization: Bearer &lt;personal API credential&gt;". The person creates the credential in the library under their account menu, API credentials; a read-only one is enough.</li>
<li>With a link that ends in #&lt;64 hex characters&gt;: GET the same URL with the header "Authorization: Token &lt;those 64 characters&gt;".</li>
</ul>
<p>Without either, the page needs a person to sign in. More: ${escape(origin)}/llms.txt</p>
</section>`;
}

/**
 * The viewer shell is a static asset, served here so each response gets a
 * fresh CSP nonce. The page renders in a sandboxed blob: iframe that inherits
 * this CSP: only nonce-stamped scripts and styles run, nothing connects out.
 */
export async function handleViewer(req: Request, env: Env, assetPath = '/viewer', prefix = '/v/'): Promise<Response> {
  const url = new URL(req.url);
  const clean = prefix === '/c/';
  // Only the title and bounded, trusted topic artwork are public. Never read a
  // bundle, credentials, guest information, or user-supplied preview URLs here.
  const reg = registry(env);
  const key = url.pathname.slice(prefix.length);
  const id = await reg.resolve(key);
  const entry = id ? await reg.get(id) : null;
  // Repo owns expiration; a stale Registry projection must not expose metadata.
  const meta = entry?.dormantAt ? { title: entry.title } : entry ? await repo(env, entry.id).info() : null;
  const title = meta?.title || 'Artifact';
  const icon = resolveIcon(meta ? entry?.icon : 'document', meta?.title);
  const origin = env.APP_ORIGIN || url.origin;
  const canonical = new URL(`${prefix}${meta && entry ? entry.slug ?? entry.id : key}`, origin).href;
  const image = new URL(`/share-icons/${icon}.png`, origin).href;
  const escape = (s: string) => s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
  const metadata = [
    ['property', 'og:type', 'website'],
    ...(!clean ? [['property', 'og:site_name', 'Catalyst']] : []),
    ['property', 'og:title', title],
    ['property', 'og:description', clean ? 'A shared page.' : 'An artifact shared with you.'],
    ['property', 'og:url', canonical],
    ['property', 'og:image', image],
    ['property', 'og:image:type', 'image/png'],
    ['property', 'og:image:width', '1200'],
    ['property', 'og:image:height', '630'],
    ['property', 'og:image:alt', `${icon} topic icon`],
    ['name', 'twitter:card', 'summary_large_image'],
    ['name', 'twitter:title', title],
    ['name', 'twitter:description', clean ? 'A shared page.' : 'An artifact shared with you.'],
    ['name', 'twitter:image', image],
    ['name', 'twitter:image:alt', `${icon} topic icon`],
  ].map(([attribute, name, value]) => `<meta ${attribute}="${name}" content="${escape(value!)}">`).join('\n');
  const favicon = 'data:image/svg+xml,' + encodeURIComponent(iconSvg(icon, true));
  // Pages may load blobs (images, media, fonts) through signed links, and nothing else.
  const blobs = `${url.origin}/b/`;
  const shell = await env.ASSETS.fetch(new URL(assetPath, req.url));
  if (!shell.ok) return shell;
  const nonce = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16))));
  const page = new HTMLRewriter()
    .on('meta[name="artifact-nonce"]', { element: el => void el.setAttribute('content', nonce) })
    .on('title', { element: el => void el.setInnerContent(title) })
    .on('head', { element: el => void el.append(`${metadata}\n<link rel="icon" type="image/svg+xml" href="${escape(favicon)}">`, { html: true }) })
    .on('body', { element: el => void el.prepend(clean ? '' : agentNote(origin, key), { html: true }) })
    .transform(shell);
  const allowEmbed = clean && !!meta && !!entry?.embeddable;
  return new Response(req.method === 'HEAD' ? null : page.body, {
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      ...(allowEmbed ? {} : { 'X-Frame-Options': 'DENY' }),
      'Content-Security-Policy': [
        "default-src 'none'",
        // Pages may compile their own WebAssembly (sql.js, image codecs, ...). It
        // gains them no network access: everything else here still applies.
        `script-src 'self' 'nonce-${nonce}' 'wasm-unsafe-eval'`,
        `style-src 'self' 'nonce-${nonce}'`,
        "style-src-attr 'unsafe-inline'",
        `img-src data: blob: ${blobs}`,
        `font-src data: blob: ${blobs}`,
        `media-src data: blob: ${blobs}`,
        "connect-src 'self'",
        'frame-src blob:',
        "object-src 'none'",
        "base-uri 'none'",
        ...(clean ? [allowEmbed ? 'frame-ancestors *' : "frame-ancestors 'none'"] : []),
      ].join('; '),
      ...secHeaders(),
    },
  });
}

function studioOrigin(env: Env): URL | null {
  const raw = (env as unknown as Record<string, string | undefined>).STUDIO_ORIGIN;
  if (!raw) return null;
  try {
    const u = new URL(raw);
    if (u.origin !== raw || u.username || u.password) return null;
    const loopback = u.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname);
    return u.protocol === 'https:' || loopback ? u : null;
  } catch { return null; }
}

/**
 * Same-origin mount for Pikchr Studio at /studio/*.
 * Fetches static assets from STUDIO_ORIGIN without forwarding session cookies
 * or credentials, and stamps this origin's CSP and framing headers.
 */
export async function handleStudio(req: Request, env: Env): Promise<Response> {
  if (req.method !== 'GET' && req.method !== 'HEAD') return new Response('Method Not Allowed', { status: 405, headers: secHeaders() });
  const origin = studioOrigin(env);
  if (!origin) return new Response('Not Found', { status: 404, headers: secHeaders() });
  const url = new URL(req.url);
  if (origin.origin === url.origin) return new Response('Studio upstream misconfigured', { status: 502, headers: secHeaders() });
  if (url.pathname === '/studio') {
    return new Response(null, { status: 308, headers: { Location: `/studio/${url.search}`, 'Cache-Control': 'no-store', ...secHeaders() } });
  }
  const subpath = url.pathname.slice('/studio'.length);
  if (!subpath.startsWith('/') || /[\0\\]/.test(subpath) || /%(?:00|2e%2e|2f|5c)/i.test(subpath)) {
    return new Response('Bad Request', { status: 400, headers: secHeaders() });
  }
  let decoded: string;
  try { decoded = decodeURIComponent(subpath); } catch { return new Response('Bad Request', { status: 400, headers: secHeaders() }); }
  if (decoded.split('/').includes('..') || /[\0\\]/.test(decoded)) {
    return new Response('Bad Request', { status: 400, headers: secHeaders() });
  }
  const upstreamUrl = new URL(subpath + url.search, origin);
  if (upstreamUrl.origin !== origin.origin) return new Response('Bad Request', { status: 400, headers: secHeaders() });
  const fwdHeaders = new Headers();
  for (const h of ['accept', 'if-none-match', 'if-modified-since']) {
    const v = req.headers.get(h);
    if (v) fwdHeaders.set(h, v);
  }
  let upstream: Response;
  try {
    upstream = await fetch(upstreamUrl.toString(), { method: req.method, headers: fwdHeaders, redirect: 'manual' });
  } catch {
    return new Response('Studio upstream unavailable', { status: 502, headers: secHeaders() });
  }
  const headers = new Headers(secHeaders());
  if ([301, 302, 303, 307, 308].includes(upstream.status)) {
    void upstream.body?.cancel();
    const loc = upstream.headers.get('Location');
    if (!loc) return new Response('Studio upstream error', { status: 502, headers });
    try {
      const target = new URL(loc, upstreamUrl);
      if (target.origin !== origin.origin) return new Response('Studio upstream error', { status: 502, headers });
      headers.set('Location', `/studio${target.pathname}${target.search}`);
      headers.set('Cache-Control', 'no-store');
      return new Response(null, { status: upstream.status, headers });
    } catch {
      return new Response('Studio upstream error', { status: 502, headers });
    }
  }
  for (const h of ['content-type', 'etag', 'last-modified', 'cache-control']) {
    const v = upstream.headers.get(h);
    if (v) headers.set(h, v);
  }
  const ct = (upstream.headers.get('content-type') ?? '').toLowerCase();
  const isHtml = ct.startsWith('text/html');
  const embedRoute = isHtml && /^\/(?:view|embed)(?:\.html)?$/.test(subpath);
  if (isHtml) headers.set('Cache-Control', 'no-store');
  if (!embedRoute) headers.set('X-Frame-Options', 'DENY');
  headers.set('Content-Security-Policy', embedRoute
    ? "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors *"
    : "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self'; connect-src 'self'; manifest-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'");
  if (req.method === 'HEAD' || upstream.status === 304) {
    void upstream.body?.cancel();
    return new Response(null, { status: upstream.status, headers });
  }
  return new Response(upstream.body, { status: upstream.status, headers });
}
