/**
 * Catalyst (html-artifact-publisher) — Cloudflare Worker
 *
 * Every artifact is a Fossil repository held by its own SQLite-backed
 * Durable Object (src/repo.ts). go-libfossil runs inside the object as wasm
 * (fossil/, src/fossil.ts); the Registry object (src/registry.ts) lists them.
 *
 * Access: the owner's bearer token, or an artifact's read, comment or write
 * token, sent as `Authorization: Token <t>`. Links carry the token in the fragment:
 *   /c/<id>#<cleanToken>     clean read link: latest version only, no chrome, history or comments
 *   /v/<id>#<readToken>      read link
 *   /v/<id>#<commentToken>   comment link: read, and comment
 *   /v/<id>#<writeToken>     edit link
 *   ...@<check-in>           that check-in instead of the tip
 *
 * Routes:
 *   GET    /healthz
 *   POST   /api/artifacts                    Create (owner)
 *   GET    /api/artifacts                    List (owner)
 *   GET    /api/artifacts/:id                Tip, title, timeline, attached responder (read)
 *   PUT    /api/artifacts/:id                New check-in; `parent` must be the tip (write)
 *   DELETE /api/artifacts/:id                Move to the recycle bin; ?forever=1 deletes now (write)
 *   POST   /api/bin/:id/restore              Restore from the recycle bin (owner)
 *   DELETE /api/bin/:id                      Delete a binned artifact forever (owner)
 *   POST   /api/artifacts/:id/comment-link   Replace the comment link; the old one stops working (write)
 *   POST   /api/artifacts/:id/clean-link     Create or replace the clean read link (write)
 *   DELETE /api/artifacts/:id/clean-link     Disable the clean read link (write)
 *   GET    /api/artifacts/:id/bundle?at=     Every file of a check-in (read)
 *   GET    /api/artifacts/:id/files/<path>   One file (read); a blob's pointer file, for blobs
 *   PUT    /api/artifacts/:id/blobs/:sha256  Upload a blob before committing its pointer (write)
 *   PUT    /api/blobs/:sha256                Upload a blob for a new artifact (owner or account)
 *   GET    /b/:id/:sha256?exp=&sig=          A blob, through a signed link from the bundle
 *   GET    /api/artifacts/:id/data[/<name>]  Page data (read)
 *   PUT    /api/artifacts/:id/data/<name>    Page data (write)
 *   GET    /api/artifacts/:id/tickets?limit= The newest-changed threads with their changes (read)
 *   POST   /api/artifacts/:id/tickets        Open, reply to, resolve or reopen a thread (comment)
 *   PUT    /api/artifacts/:id/responder-status  What the responder is doing about a thread (write)
 *   GET    /api/artifacts/:id/attachments?target=<ticket>    A thread's attachments, with signed links (read)
 *   PUT    /api/artifacts/:id/attachments/:sha256            Upload an attachment's bytes to R2 (comment)
 *   POST   /api/artifacts/:id/attachments    Attach text, or bytes uploaded with PUT, to a thread (comment)
 *   DELETE /api/artifacts/:id/attachments    Remove a thread's attachment; its bytes stay (comment)
 *   GET    /a/:id?target=&name=&exp=&sig=    An attachment, through a signed link from the list
 *   GET    /api/artifacts/:id/timeline?since=<hash>&type=t   Entries that arrived after <hash> (read)
 *   POST   /r/:id                            Fossil sync: `fossil clone https://editor:<writeToken>@host/r/<id>`
 *   GET    /v/:id                            Viewer
 */

import { Repo } from './repo';
import { preview } from './preview';
import { publicationRoutes } from './publications';
import { accountRoutes, artifactCaller, csrf, identity, normalizeCollection, normalizeProject, normalizeTopics, parseTopicParams, readBody } from './accounts';
import { Registry, type Entry } from './registry';
import { wakeDormant, dormantRole, dormantView, runDormancy } from './dormant';
import { blobKey, blobLinks, getBlob, missingBlobs, pointersIn, putBlob } from './blobs';
import type { FossilReply } from './fossil';
import { b64decode, b64encode, clampTtl, genId, genToken, isoOrNull, sha256hex } from './util';
import { ATTACHED_FILE, attachedFrom } from './attached';
import { RESPONDER_STATUS_FILE, statusFrom, statusRequest } from './responder-status';
import { ticketAuthor } from './ticket-author';
import type { Caller } from './repo';
import { discussionQuery, correctionInput, viewInput, commentIdentityPrecondition } from './discussion';
import { TICKET_BODY, ticketChange } from './ticket-body';
import { ticketKind, wake, wakeKind, type WakeKind } from './wake';
import { guestToken } from './guest';
import { validIcon, ICON_NAMES } from '../public/icons.js';
import {
  accessAuthority, body, changeAuthor, corsHeaders, json, missingReply, principal,
  registry, reply, repo, secHeaders, uploaders, withCors, type Actor,
} from './routes/http';
import { discussionPerson, discussionRate, handleGuest, handleGuestAdmin, handleGuestClaim } from './routes/guests';
import { handleAttachmentLink, handleAttachments } from './routes/attachments';
import { handleStudio, handleViewer } from './routes/viewer-shell';

export { Repo, Registry };

/** Validate a files object: { "path": "base64" }. */
function validFiles(files: unknown): files is Record<string, string> {
  if (!files || typeof files !== 'object') return false;
  return Object.entries(files).every(([k, v]) =>
    typeof v === 'string' && /^[^\0\\]{1,255}$/.test(k) && !k.startsWith('/') && !k.split('/').includes('..'));
}

// ─── Wake on X-Wake ──────────────────────────────────────────────────────────
//
// A write carrying `X-Wake: <kind>` (comment, reply, resolve or publish) tells
// the configured wake sink (src/wake.ts) the artifact changed. Runs after the
// response; never fails or delays the write.

function wakeOnHeader(env: Env, ctx: ExecutionContext, req: Request, id: string, tip: string, author: string): void {
  const kind = wakeKind(req.headers.get('X-Wake'));
  if (kind) ctx.waitUntil(wake(env, { artifact: id, checkin: tip, ticket: null, author, kind }));
}

// A ticket change wakes the sink whether it came through the API or a fossil
// push. `checkin` is the change's own artifact hash, so the idempotency key
// `<artifact>-<hash>` names the change, not the page: the same change seen
// twice carries the same key, and the receiver drops the second.
function wakeOnTicket(env: Env, ctx: ExecutionContext, id: string, ticket: string, change: string, author: string, kind: WakeKind): void {
  ctx.waitUntil(wake(env, { artifact: id, checkin: change, ticket, author, kind }));
}

// ─── Handlers ────────────────────────────────────────────────────────────────

interface CreateBody {
  icon?: string | null;
  title?: string;
  slug?: string;
  ttlSeconds?: number | null;
  message?: string;
  user?: string;
  files?: Record<string, string>;
  cleanLink?: boolean;
  project?: string | null;
  collection?: string | null;
  topics?: string[];
  embeddable?: boolean;
}

/** A project names the repository a page came from (owner/name); anything else is refused. */
const validProject = (p: unknown): p is string | null | undefined => p == null || (typeof p === 'string' && /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/.test(p) && !p.includes('..'));
const PROJECT_ERROR = 'project must be 1-200 characters: letters, digits, dot, underscore, slash and hyphen';

async function handleCreate(req: Request, env: Env): Promise<Response> {
  const actor = await identity(req, env);
  if (!actor.legacy && !actor.user) return json({ error: 'Unauthorized' }, 401);
  const b = await body<CreateBody>(req, env);
  if (!b || !validFiles(b.files) || !Object.keys(b.files).length) {
    return json({ error: 'Body must be JSON with files: { "index.html": "<base64>", ... }' }, 400);
  }
  if (b.slug != null && (!/^[a-z0-9-]{1,64}$/.test(b.slug) || b.slug === 'organize')) {
    return json({ error: 'slug must be 1-64 chars: lowercase letters, digits, hyphens (and not reserved)' }, 400);
  }
  if (!validIcon(b.icon)) return json({ error: `icon must be null or one of: ${ICON_NAMES.join(', ')}` }, 400);
  if (!validProject(b.project)) return json({ error: PROJECT_ERROR }, 400);
  const parsedCollection = normalizeCollection(b.collection);
  if ('error' in parsedCollection) return json({ error: parsedCollection.error }, 400);
  const parsedTopics = normalizeTopics(b.topics);
  if ('error' in parsedTopics) return json({ error: parsedTopics.error }, 400);
  if (b.embeddable !== undefined && typeof b.embeddable !== 'boolean') return json({ error: 'embeddable must be boolean' }, 400);
  const pointers = pointersIn(b.files);
  const shas = Object.values(pointers).map(p => p.sha256);
  const missing = await missingBlobs(env, pointers, await registry(env).allowedBlobs('', [principal(actor)], shas));
  if (missing.length) return missingReply(missing);
  const title = String(b.title ?? '').slice(0, 300) || 'Untitled';
  const ttl = b.ttlSeconds === null ? null : clampTtl(b.ttlSeconds, parseInt(env.DEFAULT_TTL_SECONDS, 10), parseInt(env.MAX_TTL_SECONDS, 10));
  const now = Math.floor(Date.now() / 1000);
  const expiresAt = ttl != null ? now + ttl : null;
  const id = genId();
  const readToken = genToken();
  const writeToken = genToken();
  const cleanToken = b.cleanLink === true ? genToken() : '';

  if (!(await registry(env).add({ id, slug: b.slug ?? null, title, createdAt: now, updatedAt: now, expiresAt, tip: '', ownerId: actor.user?.id ?? 'instance-owner', icon: b.icon ?? 'document', project: b.project ?? null, collection: parsedCollection.value, topics: parsedTopics.value, embeddable: b.embeddable === true }))) {
    return json({ error: 'Slug already in use' }, 409);
  }
  // The Repo indexes only blobs already authorized for this artifact. Retain
  // the validated references before its first persisted snapshot is indexed.
  const referenced = await registry(env).refBlobs(id, shas);
  const r = await repo(env, id).create({
    id, title, expiresAt, readToken, writeToken, ...(cleanToken ? { cleanToken } : {}),
    user: String(b.user ?? 'owner').slice(0, 64), message: String(b.message ?? 'Publish').slice(0, 1000), files: b.files,
  });
  if (!r.ok || !r.result) {
    await registry(env).remove(id);
    return reply(r);
  }
  await registry(env).touch(id, r.result.tip);
  await registry(env).consumeUploads(principal(actor), referenced);
  await registry(env).audit(actor.user?.id ?? 'instance-owner', 'publish', id, title);

  const origin = new URL(req.url).origin;
  const key = b.slug ?? id;
  const page = `${origin}/v/${key}`;
  return json({
    id,
    tip: r.result.tip,
    viewerUrl: actor.explicit ? `${page}#${readToken}` : page,
    ...(cleanToken ? { cleanUrl: `${origin}/c/${key}#${cleanToken}` } : {}),
    ...(actor.explicit ? {
      editUrl: `${page}#${writeToken}`,
      commentUrl: `${page}#${await repo(env, id).commentToken({ owner: true, token: '' })}`,
      cloneUrl: `${origin.replace('://', `://editor:${writeToken}@`)}/r/${id}`,
    } : {}),
    expiresAt: isoOrNull(expiresAt),
  }, 201);
}

async function handleList(req: Request, env: Env): Promise<Response> {
  const actor = await identity(req, env);
  if (!actor.legacy && !actor.user) return json({ error: 'Unauthorized' }, 401);
  const url = new URL(req.url);
  const limit = Math.min(Math.max(parseInt(url.searchParams.get('limit') ?? '50', 10) || 50, 1), 200);
  const rawCollection = url.searchParams.get('collection');
  let collection = '';
  if (rawCollection !== null) {
    const parsedCollection = normalizeCollection(rawCollection);
    if ('error' in parsedCollection) return json({ error: parsedCollection.error }, 400);
    collection = parsedCollection.value ?? '';
  }
  const parsedTopics = parseTopicParams(url);
  if ('error' in parsedTopics) return json({ error: parsedTopics.error }, 400);
  const topics = parsedTopics.value;
  const rawProject = url.searchParams.get('project');
  let project = '';
  if (rawProject !== null) {
    const parsedProject = normalizeProject(rawProject);
    if ('error' in parsedProject) return json({ error: parsedProject.error }, 400);
    project = parsedProject.value ?? '';
  }
  const origin = url.origin;
  const entries = actor.legacy
    ? await registry(env).list(limit, { collection, topics, project })
    : (await registry(env).library(actor.user!, { admin: false, view: 'all', status: 'active', cursor: '', q: '', ownerId: '', collection, topics, project, limit })).artifacts;
  const artifacts = entries.map(e => {
    const canSeeProject = actor.legacy || ('canManage' in e && !!e.canManage);
    return {
      id: e.id, title: e.title, tip: e.tip, icon: e.icon ?? 'document',
      collection: e.collection ?? null, topics: e.topics ?? [],
      ...(canSeeProject ? { project: e.project ?? null } : {}),
      embeddable: !!e.embeddable,
      createdAt: isoOrNull(e.createdAt), updatedAt: isoOrNull(e.updatedAt), expiresAt: isoOrNull(e.expiresAt),
      viewerUrl: `${origin}/v/${e.slug ?? e.id}`,
    };
  });
  return json({ artifacts });
}

interface UpdateBody {
  icon?: string | null;
  parent?: string;
  message?: string;
  user?: string;
  title?: string;
  files?: Record<string, string>;
  project?: string | null;
  collection?: string | null;
  topics?: string[];
}

/**
 * A dormant page, read-only: details, the newest version's files and its
 * blobs come from the view the Repo stored before it slept. Discussion shows
 * as empty, and history beyond the newest version is not served.
 */
async function serveDormant(req: Request, env: Env, entry: Entry, rest: string, who: Caller, actor: Actor, canManage: boolean): Promise<Response> {
  const id = entry.id;
  const hashes = await registry(env).dormantHashes(id);
  const role = hashes ? await dormantRole(hashes, who) : null;
  const view = role ? await dormantView(env, id) : null;
  if (!role || !view) return json({ error: 'not found', code: 'not_found' }, 404);
  const url = new URL(req.url);
  const at = url.searchParams.get('at') ?? '';
  const tip = String(view.info.tip ?? view.bundle.checkin ?? '');
  if (at && !tip.startsWith(at)) return json({ error: 'this page is dormant: only its newest version is available', code: 'dormant' }, 409);
  if (rest === '') {
    if (url.searchParams.has('tip')) return json({ tip });
    const authority = accessAuthority(actor, entry, role);
    const readOnly = actor.user?.credential_access === 'read';
    if (role === 'clean') return json({ id, title: entry.title, icon: entry.icon ?? 'document', role, tip, canComment: false, canModerate: false, guestDiscussion: false, dormant: true });
    return json({
      ...view.info, id, title: entry.title, icon: entry.icon ?? 'document', collection: entry.collection ?? null, topics: entry.topics ?? [], ...(canManage ? { project: entry.project ?? null } : {}), embeddable: !!entry.embeddable, role, authority, expiresAt: null, canManage,
      ...(readOnly ? { credentialAccess: 'read' } : {}),
      // A comment link or the edit link may still comment: posting wakes the page.
      canComment: role === 'comment' || role === 'write', canModerate: role === 'comment' || role === 'write',
      guestDiscussion: false, attached: null, dormant: true, dormantAt: isoOrNull(entry.dormantAt ?? null),
    });
  }
  if (rest === '/bundle') {
    const pointers = pointersIn(view.bundle.files);
    const allowed = await registry(env).allowedBlobs(id, [`artifact:${id}`], Object.values(pointers).map(p => p.sha256));
    const linked = Object.fromEntries(Object.entries(pointers).filter(([, p]) => allowed.includes(p.sha256)));
    const missing = [...view.bundle.missing ?? [], ...Object.keys(pointers).filter(path => !(path in linked))];
    return json({ ...view.bundle, missing, blobs: await blobLinks(env, id, linked) });
  }
  if (rest.startsWith('/files/')) {
    if (role === 'clean') return json({ error: 'not found', code: 'not_found' }, 404);
    let path: string;
    try { path = decodeURIComponent(rest.slice('/files/'.length)); } catch { return json({ error: 'not found', code: 'not_found' }, 404); }
    const data = view.bundle.files[path];
    if (data === undefined) return json({ error: 'not found', code: 'not_found' }, 404);
    return new Response(b64decode(data), { headers: { 'Content-Type': 'application/octet-stream', 'X-Checkin': tip, 'Cache-Control': 'no-store', ...corsHeaders(), ...secHeaders() } });
  }
  if (rest === '/tickets') {
    if (role === 'clean') return json({ error: 'this link is view-only', code: 'forbidden' }, 403);
    return json({ tickets: [], limit: 0, truncated: false, nextCursor: null, viewer: { key: null, label: '', verified: false }, guestDiscussion: false, dormant: true, responder: null });
  }
  if (rest === '/guest' && req.method === 'GET') {
    if (role === 'clean') return json({ error: 'this link is view-only', code: 'forbidden' }, 403);
    // Guest profiles sleep with the discussion; the reader can still comment, which wakes it.
    return json({ guest: null, canComment: role !== 'read', canManage, dormant: true });
  }
  return json({ error: 'this page is dormant: open it with an edit or comment to wake it', code: 'dormant' }, 409);
}

/**
 * Every successful change made with comment or edit authority, or by a
 * signed-in account, is a use of the page: an update, a comment, saved page
 * data, an attachment, a rename. Read-link guests' comments are not, so an
 * anonymous reader cannot keep a page from going quiet.
 */
async function handleArtifact(req: Request, env: Env, ctx: ExecutionContext, id: string, rest: string): Promise<Response> {
  // A request that found the page live can reach its Repo just after it went
  // to sleep, and find it empty. Run it once more: a read then gets the
  // dormant view and a change wakes the page, as if it had arrived later.
  // Only a small body is kept for the second run: a clone holds every byte the
  // first run reads, so a large upload that loses this race keeps its 404.
  const size = Number(req.headers.get('Content-Length') ?? NaN);
  const small = req.body === null || (size <= Number.parseInt(env.MAX_PAYLOAD_BYTES, 10) && !rest.startsWith('/attachments'));
  const again = req.body === null ? req : small ? req.clone() : null;
  let response = await artifactRequest(req, env, ctx, id, rest);
  if (again && response.status === 404 && (await registry(env).get(id))?.dormantAt) response = await artifactRequest(again, env, ctx, id, rest);
  // A delete is not work on the page: it is going to the recycle bin.
  if (!['GET', 'HEAD', 'OPTIONS', 'DELETE'].includes(req.method) && response.ok) {
    ctx.waitUntil((async () => {
      const actor = await identity(req, env);
      const role = actor.user ? 'account' : await repo(env, id).role(await artifactCaller(req, env, id));
      if (role === 'account' || role === 'comment' || role === 'write') await registry(env).used(id);
    })().catch(() => { /* A missed stamp is recorded by the page's next use. */ }));
  }
  return response;
}

async function artifactRequest(req: Request, env: Env, ctx: ExecutionContext, id: string, rest: string): Promise<Response> {
  const who = await artifactCaller(req, env, id);
  const actor = await identity(req, env);
  const entry = await registry(env).get(id);
  const canManage = actor.legacy || !!(actor.user && (actor.user.role === 'owner' || entry?.ownerId === actor.user.id));
  const stub = repo(env, id);
  const url = new URL(req.url);
  const at = url.searchParams.get('at') ?? '';
  const method = req.method;

  if (entry?.dormantAt) {
    // Reading a dormant page is answered from its view and never wakes it.
    // Anything else (an edit, a comment, saved data, a link change, Wake)
    // rebuilds the repository first and then runs as usual.
    if (method === 'GET' || method === 'HEAD') return serveDormant(req, env, entry, rest, who, actor, canManage);
    // Only comment or edit authority may wake it: a reader or a stranger
    // cannot pull a page out of dormancy by posting at it.
    const hashes = await registry(env).dormantHashes(id);
    const role = hashes ? await dormantRole(hashes, who) : null;
    if (role !== 'comment' && role !== 'write') return json({ error: 'not found', code: 'not_found' }, 404);
    if (!(await wakeDormant(env, id))) return json({ error: 'this page is waking up; try again shortly', code: 'unavailable' }, 503);
  }
  if (rest === '/wake' && method === 'POST') {
    if ((await stub.role(who)) !== 'write') return json({ error: 'not found', code: 'not_found' }, 404);
    return json({ ok: true });
  }

  if (rest === '') {
    if (method === 'GET') {
      if (url.searchParams.has('tip')) return reply(await stub.op(who, { op: 'tip' }));
      const role = await stub.role(who);
      if (!role) return json({ error: 'not found', code: 'not_found' }, 404);
      if (role === 'clean') {
        const [meta, tipReply] = await Promise.all([
          stub.info(),
          stub.op(who, { op: 'tip' }) as Promise<FossilReply<{ tip: string }>>,
        ]);
        if (!meta) return json({ error: 'not found', code: 'not_found' }, 404);
        if (!tipReply.ok || !tipReply.result) return reply(tipReply);
        return json({
          id, title: meta.title, icon: entry?.icon ?? 'document', role: 'clean',
          tip: tipReply.result.tip, canComment: false, canModerate: false, guestDiscussion: false,
        });
      }
      const r = (await stub.op(who, { op: 'info' })) as FossilReply<Record<string, unknown>>;
      if (!r.ok) return reply(r);
      const readOnly = actor.user?.credential_access === 'read';
      const authority = accessAuthority(actor, entry, role);
      // A named account opening the page is a use; anonymous link holders are not.
      if (actor.user) ctx.waitUntil(registry(env).used(id));
      const [meta, readToken, commentToken, cleanToken, flag] = await Promise.all([
        stub.info(),
        // Only a Registry-authorized manager may retrieve the reusable read
        // link through account access. Named editors/readers keep their grants.
        // A read-only credential gets no link tokens: any of them would let its agent
        // write (comment as a guest or editor) outside the read-only gate.
        readOnly ? null : stub.readToken(canManage ? { owner: true, token: '' } : who),
        readOnly ? null : stub.commentToken(who),
        readOnly ? null : stub.cleanToken(who),
        stub.op(who, { op: 'uvGet', name: ATTACHED_FILE }) as Promise<FossilReply<{ data: string | null }>>,
      ]);
      return json({
        id, title: meta?.title, icon: entry?.icon ?? 'document', collection: entry?.collection ?? null, topics: entry?.topics ?? [], ...(canManage ? { project: entry?.project ?? null } : {}), embeddable: !!entry?.embeddable, role, authority, expiresAt: isoOrNull(meta?.expiresAt ?? null), ...r.result, canManage,
        ...(readOnly ? { credentialAccess: 'read' } : {}),
        // A read-link holder (or a read-role account) may discuss as a guest;
        // moderation stays with the existing comment and edit roles.
        canComment: role !== 'read' || !(await stub.guestByToken(guestToken(req) ? await sha256hex(guestToken(req)) : ''))?.blocked,
        canModerate: role === 'comment' || role === 'write',
        guestDiscussion: true,
        attached: attachedFrom(flag.ok ? flag.result?.data : null),
        ...(readToken ? { readToken } : {}), ...(commentToken ? { commentToken } : {}), ...(cleanToken ? { cleanToken } : {}),
      });
    }
    if (method === 'PUT') {
      const b = await body<UpdateBody>(req, env);
      if (!b || !validFiles(b.files) || typeof b.parent !== 'string' || !b.parent) {
        return json({ error: 'Body must be JSON with parent (the check-in you started from) and files' }, 400);
      }
      if (b.title !== undefined && actor.user && !canManage) return json({ error: 'Artifact owner required to rename', code: 'owner_required' }, 403);
      if ((b.collection !== undefined || b.topics !== undefined) && actor.user && !canManage) return json({ error: 'Artifact owner required to organize', code: 'owner_required' }, 403);
      if ((await stub.role(who)) !== 'write') return reply(await stub.op(who, { op: 'commit' }));
      if (!validIcon(b.icon)) return json({ error: `icon must be null or one of: ${ICON_NAMES.join(', ')}` }, 400);
      if (!validProject(b.project)) return json({ error: PROJECT_ERROR }, 400);
      const parsedCollection = b.collection === undefined ? undefined : normalizeCollection(b.collection);
      if (parsedCollection && 'error' in parsedCollection) return json({ error: parsedCollection.error }, 400);
      const parsedTopics = b.topics === undefined ? undefined : normalizeTopics(b.topics);
      if (parsedTopics && 'error' in parsedTopics) return json({ error: parsedTopics.error }, 400);
      const pointers = pointersIn(b.files);
      // Record the references before checking R2, so no other artifact's deletion removes these blobs mid-commit.
      // Blobs being deleted are not referenced, and so count as missing.
      const allowed = await registry(env).refBlobs(id, await registry(env).allowedBlobs(id, uploaders(id, actor), Object.values(pointers).map(p => p.sha256)));
      const missing = await missingBlobs(env, pointers, allowed);
      if (missing.length) return missingReply(missing);
      const user = String(b.user ?? 'web').slice(0, 64);
      const r = (await stub.op(who, {
        op: 'commit', parent: b.parent, files: b.files, comment: String(b.message ?? 'Update').slice(0, 1000), user,
      })) as FossilReply<{ tip: string }>;
      const title = typeof b.title === 'string' ? b.title.slice(0, 300) : undefined;
      const collectionChanged = parsedCollection !== undefined && parsedCollection.value !== (entry?.collection ?? null);
      const topicsChanged = parsedTopics !== undefined && JSON.stringify(parsedTopics.value) !== JSON.stringify(entry?.topics ?? []);
      const iconChanged = b.icon !== undefined && (b.icon ?? 'document') !== (entry?.icon ?? 'document');
      const nextProject = actor.user && !canManage ? null : (b.project ?? null);
      if (r.code === 'unchanged' && r.result?.tip && (iconChanged || collectionChanged || topicsChanged)) {
        if (title) await stub.rename(title);
        await registry(env).touch(id, undefined, title, b.icon, nextProject, parsedCollection?.value, parsedTopics?.value);
        return json({ tip: r.result.tip, parent: r.result.tip });
      }
      if (!r.ok || !r.result) return reply(r);
      if (title) await stub.rename(title);
      await registry(env).touch(id, r.result.tip, title, b.icon, nextProject, parsedCollection?.value, parsedTopics?.value);
      if (actor.legacy || actor.user) await registry(env).consumeUploads(principal(actor), allowed);
      wakeOnHeader(env, ctx, req, id, r.result.tip, user);
      return json(r.result);
    }
    if (method === 'DELETE') {
      if ((await stub.role(who)) !== 'write') return json({ error: 'Unauthorized' }, 401);
      if (actor.user && !canManage) return json({ error: 'Artifact owner required' }, 403);
      // Delete moves the page to the recycle bin, where its owner can restore
      // it for BIN_SECONDS. ?forever=1 skips the bin and frees it now.
      const forever = ['1', 'true'].includes(url.searchParams.get('forever') ?? '');
      if (forever) await Promise.all([stub.destroy(), registry(env).remove(id)]);
      else {
        const binned = await stub.bin('deleted', actor.user?.id ?? 'instance-owner', entry?.title ?? null);
        // Another request binned it first: one delete, one audit entry.
        if (!binned.found) return json({ error: 'not found', code: 'not_found' }, 404);
        // The library must stop listing it, and serving its bytes, now. If
        // the projection failed, hide the row directly; the Repo's retry then
        // lands the same state under its revision.
        if (!binned.projected) await registry(env).hideBinned(id, 'deleted', binned.revision);
      }
      await registry(env).audit(actor.user?.id ?? 'instance-owner', forever ? 'delete_forever' : 'delete', id, entry?.title);
      return new Response(null, { status: 204, headers: { ...corsHeaders(), ...secHeaders() } });
    }
  }

  if (rest === '/comment-link' && method === 'POST') {
    if ((await stub.role(who)) === null) return json({ error: 'not found', code: 'not_found' }, 404);
    const token = await stub.rotateCommentToken(who);
    if (!token) return json({ error: 'the edit link is required to replace the comment link' }, 403);
    await registry(env).audit(actor.user?.id ?? 'instance-owner', 'rotate-comment-link', id, entry?.title);
    return json({ commentToken: token, commentUrl: `${url.origin}/v/${entry?.slug ?? id}#${token}` });
  }

  if (rest === '/clean-link' && method === 'POST') {
    if ((await stub.role(who)) === null) return json({ error: 'not found', code: 'not_found' }, 404);
    const token = await stub.rotateCleanToken(who);
    if (!token) return json({ error: 'the edit link is required to manage the clean read link' }, 403);
    await registry(env).revokeShortLinks(id, 'clean');
    await registry(env).audit(actor.user?.id ?? 'instance-owner', 'rotate-clean-link', id, entry?.title);
    return json({ cleanToken: token, cleanUrl: `${url.origin}/c/${entry?.slug ?? id}#${token}` });
  }

  if (rest === '/clean-link' && method === 'DELETE') {
    if ((await stub.role(who)) === null) return json({ error: 'not found', code: 'not_found' }, 404);
    if (!(await stub.revokeCleanToken(who))) return json({ error: 'the edit link is required to manage the clean read link' }, 403);
    await registry(env).revokeShortLinks(id, 'clean');
    await registry(env).audit(actor.user?.id ?? 'instance-owner', 'revoke-clean-link', id, entry?.title);
    return json({ ok: true });
  }

  if (rest === '/short-links' && method === 'GET') {
    if (!entry) return json({ error: 'not found', code: 'not_found' }, 404);
    if (!canManage) return json({ error: 'Artifact owner required', code: 'forbidden' }, 403);
    if (!(await stub.info())) return json({ error: 'not found', code: 'not_found' }, 404);
    const codes = await registry(env).activeShortLinks(id);
    return json({
      read: codes.read ? `${url.origin}/s/${codes.read}` : null,
      clean: codes.clean ? `${url.origin}/s/${codes.clean}` : null,
      codes,
    });
  }

  if (rest === '/short-link') {
    if (!entry) return json({ error: 'not found', code: 'not_found' }, 404);
    if (!canManage) return json({ error: 'Artifact owner required', code: 'forbidden' }, 403);
    if (!(await stub.info())) return json({ error: 'not found', code: 'not_found' }, 404);
    if (method === 'POST') {
      const b = await readBody(req, 1024);
      const mode = b?.mode;
      if (mode !== 'read' && mode !== 'clean') {
        return json({ error: 'mode must be "read" or "clean"; edit and sync links cannot be shortened' }, 400);
      }
      const ownerCaller: Caller = { owner: true, token: '' };
      const token = mode === 'clean' ? await stub.cleanToken(ownerCaller) : await stub.readToken(ownerCaller);
      if (!token) {
        return json({ error: mode === 'clean' ? 'Enable the clean read link before creating a short link for it' : 'Read link unavailable' }, 400);
      }
      const created = await registry(env).createShortLink(id, mode, token);
      await registry(env).audit(actor.user?.id ?? 'instance-owner', 'create-short-link', id, entry.title, mode);
      return json({ code: created.code, mode: created.mode, shortUrl: `${url.origin}/s/${created.code}` }, 201);
    }
    if (method === 'DELETE') {
      const rawMode = url.searchParams.get('mode');
      let mode: 'read' | 'clean' | undefined;
      if (rawMode !== null) {
        if (rawMode !== 'read' && rawMode !== 'clean') return json({ error: 'mode must be "read" or "clean"' }, 400);
        mode = rawMode;
      } else if (req.headers.get('Content-Type')?.includes('application/json')) {
        const b = await readBody(req, 1024);
        if (b?.mode !== undefined) {
          if (b.mode !== 'read' && b.mode !== 'clean') return json({ error: 'mode must be "read" or "clean"' }, 400);
          mode = b.mode;
        }
      }
      await registry(env).revokeShortLinks(id, mode);
      await registry(env).audit(actor.user?.id ?? 'instance-owner', 'revoke-short-link', id, entry.title, mode ?? 'all');
      return json({ ok: true });
    }
    return json({ error: 'Method Not Allowed' }, 405);
  }

  if (rest === '/edit-link' && method === 'POST') {
    if ((await stub.role(who)) === null) return json({ error: 'not found', code: 'not_found' }, 404);
    // Named editors can edit content, never manage or mint capability links.
    const allowed = actor.user ? canManage : (await stub.role(who)) === 'write';
    if (!allowed) return json({ error: 'only the artifact owner or edit-link holder can generate a new edit link' }, 403);
    const token = await stub.rotateEditToken(canManage ? { owner: true, token: '' } : who);
    if (!token) return json({ error: 'the edit link is required to replace the edit link' }, 403);
    await registry(env).audit(actor.user?.id ?? 'instance-owner', 'rotate-edit-link', id, entry?.title);
    const slug = entry?.slug ?? id;
    return json({
      editToken: token,
      editUrl: `${url.origin}/v/${slug}#${token}`,
      cloneUrl: `${url.origin.replace('://', `://editor:${token}@`)}/r/${id}`,
    });
  }

  if (rest === '/bundle' && method === 'GET') {
    const r = (await stub.op(who, { op: 'bundle', at })) as FossilReply<{ files: Record<string, string> }>;
    if (!r.ok || !r.result) return reply(r);
    const pointers = pointersIn(r.result.files);
    // Pointers pushed with fossil never passed through a commit here: link only
    // blobs this artifact already uses or that were uploaded with its edit link.
    const allowed = await registry(env).refBlobs(id, await registry(env).allowedBlobs(id, [`artifact:${id}`], Object.values(pointers).map(p => p.sha256)));
    const linked = Object.fromEntries(Object.entries(pointers).filter(([, p]) => allowed.includes(p.sha256)));
    const missing = [...(r.result as { missing?: string[] }).missing ?? [], ...Object.keys(pointers).filter(path => !(path in linked))];
    return json({ ...r.result, missing, blobs: await blobLinks(env, id, linked) });
  }

  const blob = /^\/blobs\/([^/]+)$/.exec(rest);
  if (blob && (method === 'PUT' || method === 'HEAD')) {
    if ((await stub.role(who)) !== 'write') return json({ error: 'the edit link is required to upload files' }, 403);
    const sha = blob[1]!, reg = registry(env);
    return withCors(await putBlob(req, env, sha, {
      known: async () => (await reg.allowedBlobs(id, uploaders(id, actor), [sha])).length > 0,
      busy: () => reg.deletingObject(blobKey(sha)),
      record: () => reg.recordUpload(sha, `artifact:${id}`),
    }));
  }

  if (rest.startsWith('/files/') && method === 'GET') {
    const path = decodeURIComponent(rest.slice('/files/'.length));
    const r = (await stub.op(who, { op: 'raw', path, at })) as FossilReply<{ data: string; checkin: string }>;
    if (!r.ok || !r.result) return reply(r);
    return new Response(b64decode(r.result.data), {
      headers: { 'Content-Type': 'application/octet-stream', 'X-Checkin': r.result.checkin, 'Cache-Control': 'no-store', ...corsHeaders(), ...secHeaders() },
    });
  }

  if ((rest === '/guest' || rest === '/guest/claim') && method !== 'GET' && !csrf(req)) {
    return json({ error: 'Matching Origin required' }, 403);
  }
  if (rest === '/guest') return handleGuest(req, env, id, who, actor, canManage);
  if (rest === '/guest/claim') return handleGuestClaim(req, env, id, who, actor);
  const guestAdmin = await handleGuestAdmin(req, env, id, rest, actor, entry);
  if (guestAdmin) return guestAdmin;

  if (rest === '/tickets' && method === 'GET') {
    const role = await stub.role(who);
    if (!role) return json({ error: 'not found', code: 'not_found' }, 404);
    if (role === 'clean') return json({ error: 'this link is view-only', code: 'forbidden' }, 403);
    // One engine call however many tickets there are: a comment link can add
    // tickets, and none can be deleted.
    const query = discussionQuery(url.searchParams);
    if (!query) return json({ error: 'Invalid discussion query: limit must be 1 to 200; filter, sort, identity, search and cursor must be bounded' }, 400);
    const selected = await discussionPerson(req, env, actor, query.identity);
    if (selected.missingAccount) return json({ error: 'Sign in before selecting account identity' }, 401);
    const [r, status] = await Promise.all([
      stub.discussionThreads(who, selected.person, query) as Promise<FossilReply<Record<string, unknown>>>,
      stub.op(who, { op: 'uvGet', name: RESPONDER_STATUS_FILE }) as Promise<FossilReply<{ data: string | null }>>,
    ]);
    if (!r.ok || !r.result) return reply(r);
    if (selected.canUseAccount) (r.result.viewer as Record<string, unknown>).canUseAccount = selected.canUseAccount;
    return json({ ...r.result, guestDiscussion: true, responder: statusFrom(status.ok ? status.result?.data : null) });
  }
  if (rest === '/responder-status' && method === 'PUT') {
    const change = statusRequest(await readBody(req, 1024));
    if (!change) return json({ error: 'body must be {"change": "<10 to 64 lowercase hex>", "state": "delivered|seen|working|done|failed", "step"?: "<1 to 80 characters>"}' }, 400);
    const r = await stub.responderStatus(who, change);
    if (r.code === 'not_found' && r.error === 'no such change') return json({ error: 'no such change' }, 404);
    return reply(r);
  }
  const view = /^\/tickets\/([a-f0-9]{40})\/view$/.exec(rest);
  if (view && method === 'PUT') {
    const role = await stub.role(who);
    if (!role) return json({ error: 'not found', code: 'not_found' }, 404);
    if (role === 'clean') return json({ error: 'this link is view-only', code: 'forbidden' }, 403);
    const expectedIdentity = commentIdentityPrecondition(req.headers.get('X-Comment-Identity'));
    if (expectedIdentity === null) return json({ error: 'Invalid comment identity precondition' }, 400);
    const input = viewInput(await readBody(req, 4096));
    if (!input) return json({ error: 'Invalid discussion view body' }, 400);
    const selected = await discussionPerson(req, env, actor, input.identity);
    if (selected.missingAccount) return json({ error: 'Sign in before selecting account identity' }, 401);
    return reply(await stub.discussionView(who, selected.person, view[1]!, input, expectedIdentity));
  }
  const correction = /^\/tickets\/([a-f0-9]{40})\/messages\/([a-f0-9]{40}(?:[a-f0-9]{24})?)$/.exec(rest);
  if (correction && method === 'PATCH') {
    const role = await stub.role(who);
    if (!role) return json({ error: 'not found', code: 'not_found' }, 404);
    if (role === 'clean') return json({ error: 'this link is view-only', code: 'forbidden' }, 403);
    const expectedIdentity = commentIdentityPrecondition(req.headers.get('X-Comment-Identity'));
    if (expectedIdentity === null) return json({ error: 'Invalid comment identity precondition' }, 400);
    const input = correctionInput(await readBody(req, 65536));
    if (!input) return json({ error: 'Body must contain only text (1-8000 characters) and optional identity (guest or account)' }, 400);
    const selected = await discussionPerson(req, env, actor, input.identity);
    if (selected.missingAccount) return json({ error: 'Sign in before selecting account identity' }, 401);
    const limited = await discussionRate(req, env, id, selected.person);
    if (limited) return limited;
    const r = await stub.correctDiscussion(who, selected.person, correction[1]!, correction[2]!, input.text, expectedIdentity);
    if (!r.ok || !r.result) return reply(r);
    const { discussion: _discussion, author: _author, ...result } = r.result;
    // A text correction is history, never a new request for agent work.
    return json(result);
  }
  if (rest === '/tickets' && method === 'POST') {
    const expectedIdentity = commentIdentityPrecondition(req.headers.get('X-Comment-Identity'));
    if (expectedIdentity === null) return json({ error: 'Invalid comment identity precondition' }, 400);
    const b = await readBody(req, 65536);
    const change = b && ticketChange(b);
    if (!change) return json({ error: TICKET_BODY }, 400);
    const role = await stub.role(who);
    if (role === 'clean') return json({ error: 'this link is view-only', code: 'forbidden' }, 403);
    // Read credentials discuss as an identified guest or verified account.
    // Selecting account authorship never replaces the artifact capability;
    // the Repo derives authority and ordinary discussion wakes nobody.
    const selected = await discussionPerson(req, env, actor, change.identity);
    if (selected.missingAccount) return json({ error: 'Sign in before selecting account identity' }, 401);
    if (role === 'read') {
      const limited = await discussionRate(req, env, id, selected.person);
      if (limited) return limited;
    }
    let user = changeAuthor(role, actor);
    if (change.asResponder) {
      // Only the edit link itself: attached.json is what it can already set.
      if (role !== 'write' || actor.user || actor.legacy) return json({ error: 'asResponder needs the edit link' }, 403);
      const flag = (await stub.op(who, { op: 'uvGet', name: ATTACHED_FILE })) as FossilReply<{ data: string | null }>;
      const attached = attachedFrom(flag.ok ? flag.result?.data : null);
      if (attached) user = ticketAuthor({ kind: 'responder', name: attached.responder });
    }
    const r = await stub.discussionPost(who, selected.person, change, user, expectedIdentity);
    if (!r.ok || !r.result) return reply(r);
    const { discussion, author, ...result } = r.result;
    if (!discussion) wakeOnTicket(env, ctx, id, result.ticketUuid, result.artifact, author, ticketKind(!change.ticketUuid, change.fields));
    return json(result, change.ticketUuid ? 200 : 201);
  }
  const attachments = await handleAttachments(req, env, id, rest, who, actor);
  if (attachments) return attachments;
  if (rest === '/timeline' && method === 'GET') {
    const since = url.searchParams.get('since') ?? '';
    const types = url.searchParams.getAll('type');
    if (!/^([0-9a-f]{40}|[0-9a-f]{64})$/.test(since) || types.length > 8 || types.some(t => !/^(ci|e|f|g|t|w)$/.test(t))) {
      return json({ error: 'since must be a full artifact hash; type may be ci, e, f, g, t or w' }, 400);
    }
    const r = (await stub.op(who, { op: 'timelineSince', hash: since, types })) as FossilReply<unknown[]>;
    return r.ok ? json({ timeline: r.result }) : reply(r);
  }

  if (rest === '/data' && method === 'GET') {
    const r = (await stub.op(who, { op: 'uvList' })) as FossilReply<string[]>;
    return r.ok ? json((r.result ?? []).filter(n => n.startsWith('data/')).map(n => n.slice(5))) : reply(r);
  }
  const data = /^\/data\/([A-Za-z0-9._-]{1,100})$/.exec(rest);
  if (data) {
    const name = `data/${data[1]}`;
    if (method === 'GET') {
      const r = (await stub.op(who, { op: 'uvGet', name })) as FossilReply<{ data: string | null }>;
      if (!r.ok || !r.result) return reply(r);
      if (r.result.data == null) return json(null);
      return new Response(b64decode(r.result.data), {
        headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...corsHeaders(), ...secHeaders() },
      });
    }
    if (method === 'PUT') {
      const maxBytes = Number.parseInt(env.MAX_PAYLOAD_BYTES, 10);
      const reader = req.body?.getReader();
      let text = '', bytes = 0;
      const decoder = new TextDecoder();
      if (!reader) return json({ error: 'Page data must be JSON' }, 400);
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value.length;
        if (bytes > maxBytes) { await reader.cancel(); return json({ error: 'Page data too large' }, 413); }
        text += decoder.decode(value, { stream: true });
      }
      text += decoder.decode();
      try { JSON.parse(text); } catch { return json({ error: 'Page data must be JSON' }, 400); }
      const r = await stub.op(who, { op: 'uvSet', name, data: b64encode(new TextEncoder().encode(text)) });
      return reply(r);
    }
  }
  return json({ error: 'Not Found' }, 404);
}

/**
 * Fossil's sync protocol (application/x-fossil). A push that stored ticket
 * changes wakes the sink once for each, as the ticket API does; a clone, a
 * pull, or a push of artifacts the repository already had stores nothing and
 * wakes nobody.
 */
async function handleSync(req: Request, env: Env, ctx: ExecutionContext, id: string): Promise<Response> {
  const type = (req.headers.get('Content-Type') ?? '').split(';')[0]!.trim().toLowerCase();
  if (type !== 'application/x-fossil') return new Response('send sync requests as application/x-fossil\n', { status: 415 });
  const cookie = (req.headers.get('Cookie') ?? '').match(/(?:^|;\s*)x-f-l-c=([^;]*)/)?.[1] ?? '';
  // Fossil needs the repository itself. Sync carries its credentials inside
  // the body, past where this could check them, so it never wakes a page:
  // the owner wakes it (Wake, an edit or a comment) and then clones.
  if ((await registry(env).get(id))?.dormantAt) return errorReply('this page is dormant: wake it with an edit, a comment or Wake in the library, then sync again');
  const r = await repo(env, id).sync(new Uint8Array(await req.arrayBuffer()), cookie);
  if (r.code === 'not_found') return new Response('not found\n', { status: 404 });
  // Anything that failed was rolled back; tell the client so it stops.
  if (!r.ok || !r.result) return errorReply(r.error ?? 'sync failed');
  for (const t of r.result.tickets ?? []) wakeOnTicket(env, ctx, id, t.ticket, t.change, t.author, t.kind);
  // A push that stored something is work on the page; clones and pulls are not.
  if (r.result.stored) ctx.waitUntil(registry(env).used(id));
  return new Response(b64decode(r.result.data), { headers: { 'Content-Type': 'application/x-fossil', 'Cache-Control': 'no-store' } });
}

/**
 * A sync reply holding one error card: a 4-byte big-endian length of the
 * uncompressed body, then the body zlib-compressed (Fossil sync protocol §4.1).
 */
async function errorReply(message: string): Promise<Response> {
  const fossilized = message.replace(/\\/g, '\\\\').replace(/ /g, '\\s').replace(/\n/g, '\\n');
  const text = new TextEncoder().encode(`error ${fossilized}\n`);
  const z = new Uint8Array(await new Response(new Blob([text]).stream().pipeThrough(new CompressionStream('deflate'))).arrayBuffer());
  const out = new Uint8Array(4 + z.length);
  new DataView(out.buffer).setUint32(0, text.length);
  out.set(z, 4);
  return new Response(out, { headers: { 'Content-Type': 'application/x-fossil', 'Cache-Control': 'no-store' } });
}

// ─── Entry point ─────────────────────────────────────────────────────────────

export default {
  /** The nightly lifecycle pass (wrangler.jsonc triggers.crons). */
  async scheduled(_event: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(runDormancy(env).then(() => undefined, e => console.error(`dormancy pass: ${String(e)}`)));
  },
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(req.url);
    const path = url.pathname;
    const method = req.method;

    if (method === 'OPTIONS' && path.startsWith('/api/')) return new Response(null, { status: 204, headers: corsHeaders() });
    if (method === 'GET' && path === '/healthz') return json({ status: 'ok', ts: Date.now() });

    if (path.startsWith('/api/') && !csrf(req)) return json({ error: 'Matching Origin required' }, 403);
    // A read-only credential may read anything its account can, and change nothing.
    // The one GET that hands out link tokens (artifact info) withholds them from it.
    if (!['GET', 'HEAD'].includes(method) && (req.headers.get('Authorization') ?? '').startsWith('Bearer ')
      && (await identity(req, env)).user?.credential_access === 'read') {
      return json({ error: 'This credential is read-only. Create a full-access credential to publish or change things.', code: 'read_only_credential' }, 403);
    }
    const accountResponse = await accountRoutes(req, env);
    if (accountResponse) return accountResponse;
    const publicationResponse = await publicationRoutes(req, env);
    if (publicationResponse) return withCors(publicationResponse);
    if (method === 'GET' && (path === '/' || path === '/login')) {
      const shell = await env.ASSETS.fetch(new URL('/index.html', req.url));
      return new Response(shell.body, { status: shell.status, headers: { ...secHeaders(), 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Frame-Options': 'DENY', 'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'" } });
    }

    const newBlob = /^\/api\/blobs\/([^/]+)$/.exec(path);
    if (newBlob && (method === 'PUT' || method === 'HEAD')) {
      const actor = await identity(req, env);
      if (!actor.legacy && !actor.user) return json({ error: 'Unauthorized' }, 401);
      const sha = newBlob[1]!, reg = registry(env), who = principal(actor);
      if (method === 'PUT') await reg.sweepBlobUploads(who);
      return withCors(await putBlob(req, env, sha, {
        known: async () => (await reg.allowedBlobs('', [who], [sha])).length > 0,
        busy: () => reg.deletingObject(blobKey(sha)),
        record: () => reg.recordUpload(sha, who),
      }));
    }

    const blobLink = /^\/b\/([A-Za-z0-9_-]{1,64})\/([0-9a-f]{64})$/.exec(path);
    if (blobLink && (method === 'GET' || method === 'HEAD')) {
      const reg = registry(env);
      return getBlob(req, env, blobLink[1]!, blobLink[2]!, async (id, sha) => (await reg.resolve(id)) === id && reg.hasBlob(id, sha));
    }

    const attachmentGet = /^\/a\/([A-Za-z0-9_-]{1,64})$/.exec(path);
    if (attachmentGet && (method === 'GET' || method === 'HEAD')) return handleAttachmentLink(req, env, attachmentGet[1]!);

    if (path === '/api/artifacts') {
      if (method === 'POST') return handleCreate(req, env);
      if (method === 'GET') return handleList(req, env);
      return json({ error: 'Method Not Allowed' }, 405);
    }

    const api = /^\/api\/artifacts\/([A-Za-z0-9_-]{1,64})(\/.*)?$/.exec(path);
    if (api) {
      const id = await registry(env).resolve(api[1]!);
      if (!id) return json({ error: 'not found', code: 'not_found' }, 404);
      return handleArtifact(req, env, ctx, id, api[2] ?? '');
    }

    const staticPreview = /^\/p\/([A-Za-z0-9_-]{1,64})$/.exec(path);
    if (staticPreview && method === 'GET') {
      const id = await registry(env).resolve(staticPreview[1]!);
      if (!id) return new Response('Preview unavailable', { status: 404 });
      return preview(req, env, id);
    }

    const sync = /^\/r\/([A-Za-z0-9_-]{1,64})\/?$/.exec(path);
    if (sync) {
      if (method !== 'POST') return Response.redirect(new URL(`/v/${sync[1]}`, req.url).toString(), 302);
      const id = await registry(env).resolve(sync[1]!);
      if (!id) return new Response('not found\n', { status: 404 });
      return handleSync(req, env, ctx, id);
    }

    const shortLink = /^\/s\/([0-9A-Za-z]{12})$/.exec(path);
    if (shortLink && (method === 'GET' || method === 'HEAD')) {
      const notFound = () => new Response('Not Found', { status: 404, headers: { 'Cache-Control': 'no-store', ...secHeaders() } });
      const row = await registry(env).resolveShortLink(shortLink[1]!);
      if (!row) return notFound();
      const expectedRole = row.mode === 'clean' ? 'clean' : 'read';
      const caller: Caller = { owner: false, token: row.token };
      let role: string | null = null;
      if (row.dormantAt) {
        const hashes = await registry(env).dormantHashes(row.artifactId);
        role = hashes ? await dormantRole(hashes, caller) : null;
      } else {
        role = await repo(env, row.artifactId).role(caller);
      }
      if (role !== expectedRole) return notFound();
      const target = `/${row.mode === 'clean' ? 'c' : 'v'}/${row.slug ?? row.artifactId}#${row.token}`;
      return new Response(null, {
        status: 302,
        headers: { Location: target, 'Cache-Control': 'no-store', ...secHeaders() },
      });
    }

    if (path === '/studio' || path.startsWith('/studio/')) return handleStudio(req, env);
    if ((method === 'GET' || method === 'HEAD') && /^\/v\/[A-Za-z0-9_-]{1,64}$/.test(path)) return handleViewer(req, env);
    if ((method === 'GET' || method === 'HEAD') && /^\/c\/[A-Za-z0-9_-]{1,64}$/.test(path)) return handleViewer(req, env, '/clean', '/c/');

    return env.ASSETS.fetch(req);
  },
};
