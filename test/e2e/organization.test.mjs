import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startWorker, freePort } from '../helpers/worker.mjs';

const exec = promisify(execFile);
const root = new URL('../..', import.meta.url);
const work = mkdtempSync(join(tmpdir(), 'artifact-organization-'));
after(() => rmSync(work, { recursive: true, force: true }));

const tokenOf = url => url.split('#')[1] ?? '';
const html = text => Buffer.from(`<!doctype html><html><body><h1>${text}</h1></body></html>`).toString('base64');

async function withWorker(body, extraVars = {}) {
  const dir = mkdtempSync(join(work, 'state-'));
  const port = await freePort();
  const app = await startWorker(dir, {
    OWNER_EMAIL: 'owner@example.com',
    APP_ORIGIN: `http://127.0.0.1:${port}`,
    TEST_MAIL_TRANSPORT: 'loopback',
    QUARRY_ORIGIN: 'https://zeitforge.app',
    ...extraVars,
  }, { port });
  const send = async (path, { method = 'GET', body: b, token, bearer, cookie = '', origin = app.base } = {}) => {
    const res = await fetch(app.base + path, {
      method,
      headers: {
        ...(origin === null ? {} : { Origin: origin }),
        ...(b === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...(cookie ? { Cookie: cookie } : {}),
        ...(token ? { Authorization: `Token ${token}` } : {}),
        ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}),
      },
      body: b === undefined ? undefined : JSON.stringify(b),
    });
    const text = await res.text();
    let json; try { json = JSON.parse(text); } catch { /* non-JSON body */ }
    return { status: res.status, json, text, headers: res.headers };
  };
  const signIn = async email => {
    const requested = await send('/api/auth/request', { method: 'POST', body: { email } });
    assert.ok(requested.json?.loginUrl, requested.text);
    const verified = await send('/api/auth/verify', { method: 'POST', body: { token: new URL(requested.json.loginUrl).hash.slice(7) } });
    assert.equal(verified.status, 200, verified.text);
    return { cookie: verified.headers.get('Set-Cookie').split(';')[0], user: verified.json.user };
  };
  try {
    await body({ base: app.base, owner: app.owner, send, signIn });
  } finally {
    app.stop();
  }
}

test('collections, topics, and manager-only project work across create, get, library facets, manage, and organize', async () => {
  await withWorker(async ({ send, signIn }) => {
    const owner = await signIn('owner@example.com');

    // Session exposes configured QUARRY_ORIGIN.
    const sess = await send('/api/session', { cookie: owner.cookie });
    assert.equal(sess.status, 200);
    assert.equal(sess.json.quarryOrigin, 'https://zeitforge.app');

    // Invite and sign in a member to verify privacy invariants.
    const inv = await send('/api/invitations', {
      method: 'POST', cookie: owner.cookie,
      body: { email: 'member@example.com', name: 'Member' },
    });
    assert.equal(inv.status, 200, inv.text);
    const member = await signIn('member@example.com');

    // Reserved slug 'organize' is rejected so it cannot shadow POST /api/artifacts/organize.
    const reservedSlug = await send('/api/artifacts', {
      method: 'POST', cookie: owner.cookie,
      body: { title: 'Reserved', slug: 'organize', files: { 'index.html': html('Reserved') } },
    });
    assert.equal(reservedSlug.status, 400);

    // Invalid topics rejected on create.
    const badTopic = await send('/api/artifacts', {
      method: 'POST', cookie: owner.cookie,
      body: { title: 'Bad topic', topics: ['-invalid'], files: { 'index.html': html('Bad') } },
    });
    assert.equal(badTopic.status, 400);

    const tooMany = await send('/api/artifacts', {
      method: 'POST', cookie: owner.cookie,
      body: {
        title: 'Too many topics',
        topics: Array.from({ length: 13 }, (_, i) => `t${i}`),
        files: { 'index.html': html('Many') },
      },
    });
    assert.equal(tooMany.status, 400);

    // Create three artifacts with different collections, topics, and projects.
    const a1 = await send('/api/artifacts', {
      method: 'POST', cookie: owner.cookie,
      body: {
        title: 'MicroVM Architecture',
        collection: 'Catalyst Fast',
        topics: ['Architecture', 'c11', 'architecture'], // normalized & deduplicated
        project: 'craft-design-group/catalyst',
        cleanLink: true,
        files: { 'index.html': html('MicroVM') },
      },
    });
    assert.equal(a1.status, 201, a1.text);

    const a2 = await send('/api/artifacts', {
      method: 'POST', cookie: owner.cookie,
      body: {
        title: 'Security Checklist',
        collection: 'Catalyst Fast',
        topics: ['architecture', 'security'],
        project: 'craft-design-group/catalyst',
        files: { 'index.html': html('Security') },
      },
    });
    assert.equal(a2.status, 201, a2.text);

    const a3 = await send('/api/artifacts', {
      method: 'POST', cookie: owner.cookie,
      body: {
        title: 'Kigumi Sidebar Spec',
        collection: 'Kigumi',
        topics: ['ux', 'architecture'],
        project: 'craft-design-group/e',
        files: { 'index.html': html('Kigumi') },
      },
    });
    assert.equal(a3.status, 201, a3.text);

    // Share a1 with member as read-only and a2 as write.
    assert.equal((await send(`/api/artifacts/${a1.json.id}/sharing`, {
      method: 'PUT', cookie: owner.cookie, body: { userId: member.user.id, permission: 'read' },
    })).status, 200);
    assert.equal((await send(`/api/artifacts/${a2.json.id}/sharing`, {
      method: 'PUT', cookie: owner.cookie, body: { userId: member.user.id, permission: 'write' },
    })).status, 200);

    // GET /api/artifacts/:id returns topics & collection, and project ONLY for manager.
    const ownerInfo = await send(`/api/artifacts/${a1.json.id}`, { cookie: owner.cookie });
    assert.equal(ownerInfo.status, 200);
    assert.equal(ownerInfo.json.collection, 'Catalyst Fast');
    assert.deepEqual(ownerInfo.json.topics, ['architecture', 'c11']);
    assert.equal(ownerInfo.json.project, 'craft-design-group/catalyst');

    const memberInfo = await send(`/api/artifacts/${a1.json.id}`, { cookie: member.cookie });
    assert.equal(memberInfo.status, 200);
    assert.equal(memberInfo.json.collection, 'Catalyst Fast');
    assert.deepEqual(memberInfo.json.topics, ['architecture', 'c11']);
    assert.equal(memberInfo.json.project, undefined, 'project must never be leaked to non-manager');

    // Clean link keeps strict minimal keys (no collection, topics, or project).
    const cleanInfo = await send(`/api/artifacts/${a1.json.id}`, { token: tokenOf(a1.json.cleanUrl) });
    assert.equal(cleanInfo.status, 200);
    assert.deepEqual(Object.keys(cleanInfo.json).sort(), ['canComment', 'canModerate', 'guestDiscussion', 'icon', 'id', 'role', 'tip', 'title']);

    // GET /api/library returns collections, topics, and manager-only projects facets.
    const ownerLib = await send('/api/library', { cookie: owner.cookie });
    assert.equal(ownerLib.status, 200, ownerLib.text);
    assert.equal(ownerLib.json.total, 3);
    assert.deepEqual(ownerLib.json.collections, [
      { name: 'Catalyst Fast', count: 2 },
      { name: 'Kigumi', count: 1 },
    ]);
    assert.deepEqual(ownerLib.json.topics, [
      { name: 'architecture', count: 3 },
      { name: 'c11', count: 1 },
      { name: 'security', count: 1 },
      { name: 'ux', count: 1 },
    ]);
    assert.deepEqual(ownerLib.json.projects, [
      { name: 'craft-design-group/catalyst', count: 2 },
      { name: 'craft-design-group/e', count: 1 },
    ]);

    // Filter by collection.
    const byCol = await send('/api/library?collection=Catalyst+Fast', { cookie: owner.cookie });
    assert.equal(byCol.status, 200);
    assert.equal(byCol.json.total, 2);

    // Filter by multiple topics (AND semantics).
    const byTwoTopics = await send('/api/library?topic=architecture&topic=security', { cookie: owner.cookie });
    assert.equal(byTwoTopics.status, 200);
    assert.equal(byTwoTopics.json.total, 1);
    assert.equal(byTwoTopics.json.artifacts[0].id, a2.json.id);

    // Filter by project (manager sees matching artifacts).
    const byProj = await send('/api/library?project=craft-design-group%2Fe', { cookie: owner.cookie });
    assert.equal(byProj.status, 200);
    assert.equal(byProj.json.total, 1);
    assert.equal(byProj.json.artifacts[0].id, a3.json.id);

    // Privacy invariant: non-manager member sees shared collections/topics, NEVER projects facet or ?project= matches.
    const memberLib = await send('/api/library', { cookie: member.cookie });
    assert.equal(memberLib.status, 200);
    assert.equal(memberLib.json.total, 2);
    assert.deepEqual(memberLib.json.projects, []);
    for (const art of memberLib.json.artifacts) {
      assert.equal(art.project, undefined);
    }
    const probeProj = await send('/api/library?project=craft-design-group%2Fcatalyst', { cookie: member.cookie });
    assert.equal(probeProj.status, 200);
    assert.equal(probeProj.json.total, 0, 'non-manager must not probe private repo via ?project=');

    // Cursor mismatch rejection when topic filter changes.
    const page1 = await send('/api/library?limit=1&topic=architecture', { cookie: owner.cookie });
    assert.equal(page1.status, 200);
    assert.ok(page1.json.nextCursor);
    const badCursor = await send(`/api/library?limit=1&topic=security&cursor=${encodeURIComponent(page1.json.nextCursor)}`, { cookie: owner.cookie });
    assert.equal(badCursor.status, 400);

    // GET /api/artifacts supports ?collection=, repeatable ?topic=, and ?project=.
    const listFiltered = await send('/api/artifacts?collection=Catalyst+Fast&topic=c11', { cookie: owner.cookie });
    assert.equal(listFiltered.status, 200);
    assert.equal(listFiltered.json.artifacts.length, 1);
    assert.equal(listFiltered.json.artifacts[0].id, a1.json.id);
    assert.deepEqual(listFiltered.json.artifacts[0].topics, ['architecture', 'c11']);

    // PATCH /api/artifacts/:id/manage updates collection, topics, and project.
    const managed = await send(`/api/artifacts/${a3.json.id}/manage`, {
      method: 'PATCH', cookie: owner.cookie,
      body: { collection: 'Catalyst Fast', topics: ['ux', 'kigumi'], project: 'craft-design-group/catalyst' },
    });
    assert.equal(managed.status, 200, managed.text);
    const a3After = await send(`/api/artifacts/${a3.json.id}`, { cookie: owner.cookie });
    assert.equal(a3After.json.collection, 'Catalyst Fast');
    assert.deepEqual(a3After.json.topics, ['kigumi', 'ux']);
    assert.equal(a3After.json.project, 'craft-design-group/catalyst');

    // Non-manager editor cannot do metadata-only collection/topics PUT or PATCH /manage.
    const memberManage = await send(`/api/artifacts/${a2.json.id}/manage`, {
      method: 'PATCH', cookie: member.cookie, body: { topics: ['hijack'] },
    });
    assert.equal(memberManage.status, 403);
    const memberPutMeta = await send(`/api/artifacts/${a2.json.id}`, {
      method: 'PUT', cookie: member.cookie,
      body: { parent: a2.json.tip, files: { 'index.html': html('Security') }, topics: ['hijack'] },
    });
    assert.equal(memberPutMeta.status, 403);

    // POST /api/artifacts/organize bulk adds/removes topics and sets collection atomically.
    const bulkOk = await send('/api/artifacts/organize', {
      method: 'POST', cookie: owner.cookie,
      body: {
        ids: [a1.json.id, a2.json.id],
        collection: 'Release Q3',
        addTopics: ['q3-ship', 'security'],
        removeTopics: ['c11'],
      },
    });
    assert.equal(bulkOk.status, 200, bulkOk.text);
    assert.equal(bulkOk.json.updated, 2);

    const a1Org = await send(`/api/artifacts/${a1.json.id}`, { cookie: owner.cookie });
    assert.equal(a1Org.json.collection, 'Release Q3');
    assert.deepEqual(a1Org.json.topics, ['architecture', 'q3-ship', 'security']);
    const a2Org = await send(`/api/artifacts/${a2.json.id}`, { cookie: owner.cookie });
    assert.equal(a2Org.json.collection, 'Release Q3');
    assert.deepEqual(a2Org.json.topics, ['architecture', 'q3-ship', 'security']);

    // Atomic rollback: if one artifact would exceed 12 topics, ZERO artifacts change.
    const fill11 = await send(`/api/artifacts/${a2.json.id}/manage`, {
      method: 'PATCH', cookie: owner.cookie,
      body: { topics: Array.from({ length: 11 }, (_, i) => `k${i}`) },
    });
    assert.equal(fill11.status, 200);
    const bulkOverflow = await send('/api/artifacts/organize', {
      method: 'POST', cookie: owner.cookie,
      body: {
        ids: [a1.json.id, a2.json.id],
        collection: 'Should Rollback',
        addTopics: ['extra1', 'extra2'],
      },
    });
    assert.equal(bulkOverflow.status, 400, bulkOverflow.text);
    const a1Unchanged = await send(`/api/artifacts/${a1.json.id}`, { cookie: owner.cookie });
    assert.equal(a1Unchanged.json.collection, 'Release Q3', 'first artifact must be untouched on atomic rollback');
    assert.ok(!a1Unchanged.json.topics.includes('extra1'));

    // Atomic rollback on permission failure: member owns m1, has a read grant on a1 (403), and has NO grant on a3 (404, no existence oracle).
    const m1 = await send('/api/artifacts', {
      method: 'POST', cookie: member.cookie,
      body: { title: 'Member Draft', collection: 'Mine', files: { 'index.html': html('Member') } },
    });
    assert.equal(m1.status, 201);
    const partialForbidden = await send('/api/artifacts/organize', {
      method: 'POST', cookie: member.cookie,
      body: { ids: [m1.json.id, a1.json.id], collection: 'Hijacked' },
    });
    assert.equal(partialForbidden.status, 403);
    assert.equal((await send(`/api/artifacts/${m1.json.id}`, { cookie: member.cookie })).json.collection, 'Mine');

    const noOracle = await send('/api/artifacts/organize', {
      method: 'POST', cookie: member.cookie,
      body: { ids: [a3.json.id], collection: 'Probed' },
    });
    assert.equal(noOracle.status, 404, 'ungranted private artifact must return 404, not 403');

    // Read-only personal API credential is refused on POST /api/artifacts/organize with 403 read_only_credential.
    const roCred = await send('/api/credentials', {
      method: 'POST', cookie: owner.cookie,
      body: { name: 'Read only org test', access: 'read' },
    });
    assert.equal(roCred.status, 201, roCred.text);
    const roOrg = await send('/api/artifacts/organize', {
      method: 'POST', bearer: roCred.json.token, origin: null,
      body: { ids: [a1.json.id], addTopics: ['nope'] },
    });
    assert.equal(roOrg.status, 403);
    assert.equal(roOrg.json.code, 'read_only_credential');

    // Audit log records topics, project, and organize under artifacts kind.
    const audit = await send('/api/admin/activity?kind=artifacts', { cookie: owner.cookie });
    assert.equal(audit.status, 200);
    const actions = new Set(audit.json.events.map(e => e.action));
    assert.ok(actions.has('topics'));
    assert.ok(actions.has('project'));
    assert.ok(actions.has('organize'));
  });
});

test('CLI supports --collection, repeatable --topic, list filters, organize, and update metadata', async () => {
  await withWorker(async ({ base, send, signIn }) => {
    const owner = await signIn('owner@example.com');
    const cred = await send('/api/credentials', {
      method: 'POST', cookie: owner.cookie,
      body: { name: 'CLI org test', access: 'full' },
    });
    assert.equal(cred.status, 201, cred.text);
    const token = cred.json.token;

    const dir = mkdtempSync(join(work, 'cli-org-'));
    const f1 = join(dir, 'one.html');
    const f2 = join(dir, 'two.html');
    writeFileSync(f1, '<!doctype html><html><body><h1>Page One</h1></body></html>');
    writeFileSync(f2, '<!doctype html><html><body><h1>Page Two</h1></body></html>');

    const runCli = async (...cliArgs) => {
      try {
        return {
          code: 0,
          ...(await exec(process.execPath, ['scripts/publish-html.mjs', ...cliArgs], {
            cwd: root, timeout: 20000,
            env: { ...process.env, HTML_PUBLISHER_URL: base, HTML_PUBLISHER_TOKEN: token },
          })),
        };
      } catch (e) {
        return { code: e.code ?? 1, stdout: e.stdout ?? '', stderr: e.stderr ?? '' };
      }
    };

    const p1 = await runCli(
      'publish', '--title', 'CLI One', '--collection', 'Alpha',
      '--topic', 'rfc', '--topic', 'architecture', '--project', 'craft-design-group/catalyst',
      '--ttl', '24h', '--json', '--no-clipboard', f1,
    );
    assert.equal(p1.code, 0, p1.stderr);
    const p1Json = JSON.parse(p1.stdout);

    const p2 = await runCli(
      'publish', '--title', 'CLI Two', '--collection', 'Beta',
      '--topic', 'rfc', '--ttl', '24h', '--json', '--no-clipboard', f2,
    );
    assert.equal(p2.code, 0, p2.stderr);
    const p2Json = JSON.parse(p2.stdout);

    // list with --collection and --topic filters.
    const listAlpha = await runCli('list', '--collection', 'Alpha', '--topic', 'architecture', '--json');
    assert.equal(listAlpha.code, 0, listAlpha.stderr);
    const alphaItems = JSON.parse(listAlpha.stdout);
    assert.equal(alphaItems.length, 1);
    assert.equal(alphaItems[0].id, p1Json.id);
    assert.deepEqual(alphaItems[0].topics, ['architecture', 'rfc']);

    // organize across both artifacts.
    const org = await runCli(
      'organize', p1Json.viewerUrl, p2Json.id,
      '--collection', 'Unified', '--add-topic', 'shipped', '--remove-topic', 'architecture', '--json',
    );
    assert.equal(org.code, 0, org.stderr);
    const orgJson = JSON.parse(org.stdout);
    assert.equal(orgJson.ok, true);
    assert.equal(orgJson.updated, 2);

    const listUnified = await runCli('list', '--collection', 'Unified', '--topic', 'shipped', '--json');
    assert.equal(listUnified.code, 0, listUnified.stderr);
    assert.equal(JSON.parse(listUnified.stdout).length, 2);

    // organize --collection none clears collection.
    const cleared = await runCli('organize', p2Json.id, '--collection', 'none', '--json');
    assert.equal(cleared.code, 0, cleared.stderr);
    const listAfterClear = await runCli('list', '--collection', 'Unified', '--json');
    assert.equal(JSON.parse(listAfterClear.stdout).length, 1);

    // update metadata-only --collection and --topic without changing files.
    const upd = await runCli(
      'update', '--collection', 'Gamma', '--topic', 'final', '--json', '--no-clipboard',
      `${base}/v/${p1Json.id}`, f1,
    );
    assert.equal(upd.code, 0, upd.stderr);
    const check = await send(`/api/artifacts/${p1Json.id}`, { bearer: token, origin: null });
    assert.equal(check.json.collection, 'Gamma');
    assert.deepEqual(check.json.topics, ['final']);
  });
});
