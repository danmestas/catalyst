import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startWorker, freePort } from '../helpers/worker.mjs';

test('optional revocable short links (/s/<code>) support read & clean only and invalidate immediately', async t => {
  const state = mkdtempSync(join(tmpdir(), 'short-links-'));
  const port = await freePort();
  const app = await startWorker(state, {
    OWNER_EMAIL: 'owner@example.com',
    APP_ORIGIN: `http://127.0.0.1:${port}`,
    TEST_MAIL_TRANSPORT: 'loopback',
  }, { port });
  t.after(() => { app.stop(); rmSync(state, { recursive: true, force: true }); });

  const call = async (path, { method, body, cookie, bearer, token } = {}) => {
    const headers = { Origin: app.base };
    if (cookie) headers.Cookie = cookie;
    if (bearer) headers.Authorization = `Bearer ${bearer}`;
    if (token) headers.Authorization = `Token ${token}`;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await fetch(app.base + path, {
      method: method ?? (body === undefined ? 'GET' : 'POST'),
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'manual',
      signal: AbortSignal.timeout(10000),
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* non-JSON */ }
    return { status: res.status, headers: res.headers, text, json };
  };

  const login = async url => {
    const res = await call('/api/auth/verify', { body: { token: new URL(url).hash.slice(7) } });
    assert.equal(res.status, 200, res.text);
    return { cookie: res.headers.get('set-cookie').split(';')[0], user: res.json.user };
  };

  const reqOwner = await call('/api/auth/request', { body: { email: 'owner@example.com' } });
  const owner = await login(reqOwner.json.loginUrl);
  const invEditor = await call('/api/invitations', { cookie: owner.cookie, body: { email: 'editor@example.com' } });
  const editor = await login(invEditor.json.loginUrl);

  const created = await call('/api/artifacts', {
    cookie: owner.cookie,
    body: {
      title: 'Short link fixture',
      ttlSeconds: null,
      cleanLink: true,
      files: { 'index.html': Buffer.from('<!doctype html><h1>Short Link Doc</h1>').toString('base64') },
    },
  });
  assert.equal(created.status, 201, created.text);
  const id = created.json.id;

  const info = (await call(`/api/artifacts/${id}`, { cookie: owner.cookie })).json;
  assert.match(info.readToken, /^[0-9a-f]{64}$/);
  assert.match(info.cleanToken, /^[0-9a-f]{64}$/);

  // Named editor cannot create, inspect, or revoke short links.
  assert.equal((await call(`/api/artifacts/${id}/sharing`, {
    method: 'PUT', cookie: owner.cookie, body: { userId: editor.user.id, permission: 'write' },
  })).status, 200);
  assert.equal((await call(`/api/artifacts/${id}/short-links`, { cookie: editor.cookie })).status, 403);
  assert.equal((await call(`/api/artifacts/${id}/short-link`, { cookie: editor.cookie, body: { mode: 'read' } })).status, 403);
  assert.equal((await call(`/api/artifacts/${id}/short-link`, { method: 'DELETE', cookie: editor.cookie })).status, 403);

  // Edit, comment, and fossil modes are strictly refused.
  for (const badMode of ['edit', 'write', 'comment', 'fossil', '']) {
    const bad = await call(`/api/artifacts/${id}/short-link`, { cookie: owner.cookie, body: { mode: badMode } });
    assert.equal(bad.status, 400, `mode ${badMode} must be rejected`);
  }

  // Create read short link (12-char base62) and verify 302 redirect + security headers.
  const readShort = await call(`/api/artifacts/${id}/short-link`, { cookie: owner.cookie, body: { mode: 'read' } });
  assert.equal(readShort.status, 201, readShort.text);
  assert.match(readShort.json.code, /^[0-9A-Za-z]{12}$/);
  assert.equal(readShort.json.mode, 'read');
  assert.equal(readShort.json.shortUrl, `${app.base}/s/${readShort.json.code}`);

  const readRedirect = await call(`/s/${readShort.json.code}`);
  assert.equal(readRedirect.status, 302);
  assert.equal(readRedirect.headers.get('location'), `/v/${id}#${info.readToken}`);
  assert.equal(readRedirect.headers.get('cache-control'), 'no-store');
  assert.equal(readRedirect.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(readRedirect.headers.get('x-robots-tag'), 'noindex, nofollow');

  // Create clean short link and verify 302 redirect to /c/<id>#<cleanToken>.
  const cleanShort = await call(`/api/artifacts/${id}/short-link`, { cookie: owner.cookie, body: { mode: 'clean' } });
  assert.equal(cleanShort.status, 201, cleanShort.text);
  assert.match(cleanShort.json.code, /^[0-9A-Za-z]{12}$/);

  const cleanRedirect = await call(`/s/${cleanShort.json.code}`);
  assert.equal(cleanRedirect.status, 302);
  assert.equal(cleanRedirect.headers.get('location'), `/c/${id}#${info.cleanToken}`);

  // Listing active short links returns both URLs.
  const listed = await call(`/api/artifacts/${id}/short-links`, { cookie: owner.cookie });
  assert.equal(listed.status, 200);
  assert.equal(listed.json.read, readShort.json.shortUrl);
  assert.equal(listed.json.clean, cleanShort.json.shortUrl);

  // Rotating clean link invalidates the clean short link immediately, leaving read intact.
  const rotatedClean = await call(`/api/artifacts/${id}/clean-link`, { method: 'POST', cookie: owner.cookie });
  assert.equal(rotatedClean.status, 200);
  assert.equal((await call(`/s/${cleanShort.json.code}`)).status, 404);
  assert.equal((await call(`/s/${readShort.json.code}`)).status, 302);

  // Explicit revoke invalidates immediately.
  const revoked = await call(`/api/artifacts/${id}/short-link?mode=read`, { method: 'DELETE', cookie: owner.cookie });
  assert.equal(revoked.status, 200);
  assert.equal((await call(`/s/${readShort.json.code}`)).status, 404);

  // Creating a fresh short link, then binning/deleting the artifact, invalidates it immediately.
  const readShort2 = await call(`/api/artifacts/${id}/short-link`, { cookie: owner.cookie, body: { mode: 'read' } });
  assert.equal(readShort2.status, 201);
  assert.equal((await call(`/s/${readShort2.json.code}`)).status, 302);
  assert.equal((await call(`/api/artifacts/${id}`, { method: 'DELETE', cookie: owner.cookie })).status, 204);
  assert.equal((await call(`/s/${readShort2.json.code}`)).status, 404);

  // Unknown or malformed codes always return 404 with no-store.
  const missing = await call('/s/000000000000');
  assert.equal(missing.status, 404);
  assert.equal(missing.headers.get('cache-control'), 'no-store');
});
