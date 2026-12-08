/** Shared HTTP response, Durable Object lookup, and caller-authority helpers for Worker routes. */

import type { Entry } from '../registry';
import type { AccessRole } from '../repo';
import type { FossilReply } from '../fossil';
import { identity, readBody } from '../accounts';
import { ticketAuthor } from '../ticket-author';

export type Actor = Awaited<ReturnType<typeof identity>>;
export type AccessAuthority =
  | 'owner'
  | 'instance-owner'
  | 'named-editor'
  | 'named-reader'
  | 'edit-link'
  | 'comment-link'
  | 'read-link'
  | 'clean-link';

export function secHeaders(): Record<string, string> {
  return {
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'X-Robots-Tag': 'noindex, nofollow',
    'Permissions-Policy': 'accelerometer=(), camera=(), geolocation=(), microphone=(), payment=()',
  };
}

export function corsHeaders(): Record<string, string> {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type, X-Wake, X-Comment-Identity',
    'Access-Control-Max-Age': '86400',
  };
}

export function json(data: unknown, status = 200, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...corsHeaders(), ...secHeaders(), ...extra },
  });
}

const STATUS: Record<string, number> = {
  bad_request: 400, forbidden: 403, not_found: 404, conflict: 409, identity_changed: 409, unchanged: 409, too_large: 413, discussion_too_large: 413, quota: 413, aborted: 500, internal: 500,
};

/** A Fossil reply as an HTTP response: the result, or the error with its status. */
export function reply(r: FossilReply<unknown>): Response {
  if (r.ok) return json(r.result);
  const oversized = r.code === 'discussion_too_large'
    ? { ticketUuid: r.ticketUuid, ref: r.ref, resumeCursor: r.resumeCursor ?? null } : {};
  return json({ error: r.error, code: r.code, ...oversized }, STATUS[r.code ?? 'internal'] ?? 500);
}

export function missingReply(paths: string[]): Response {
  return json({ error: `upload these files before committing them: ${paths.join(', ')}`, code: 'missing_blob', missing: paths }, 400);
}

/** Why the caller holds `role` on this artifact (never returned when unauthorized). */
export function accessAuthority(actor: Actor, entry: Entry | null, role: AccessRole): AccessAuthority {
  if (actor.legacy) return 'instance-owner';
  if (actor.user) {
    if (entry?.ownerId === actor.user.id) return 'owner';
    if (actor.user.role === 'owner') return 'instance-owner';
    return role === 'write' ? 'named-editor' : 'named-reader';
  }
  if (role === 'write') return 'edit-link';
  if (role === 'comment') return 'comment-link';
  if (role === 'clean') return 'clean-link';
  return 'read-link';
}

/** Who an upload counts for: the instance owner's bearer token, or an account. */
export const principal = (actor: Actor) => (actor.user ? `user:${actor.user.id}` : 'owner');
/** Uploads a commit to artifact `id` may use: its edit link's, and the caller's own. */
export const uploaders = (id: string, actor: Actor) => [`artifact:${id}`, ...(actor.legacy || actor.user ? [principal(actor)] : [])];

export function withCors(res: Response): Response {
  const out = new Response(res.body, res);
  for (const [k, v] of Object.entries({ ...corsHeaders(), ...secHeaders() })) out.headers.set(k, v);
  return out;
}

/** The JSON body, or null when it is missing, malformed or over MAX_PAYLOAD_BYTES. */
export async function body<T>(req: Request, env: Env): Promise<T | null> {
  return await readBody(req, parseInt(env.MAX_PAYLOAD_BYTES, 10)) as T | null;
}

export function registry(env: Env) {
  return env.REGISTRY.getByName('registry');
}

export function repo(env: Env, id: string) {
  return env.REPO.getByName(id);
}

/** The author a ticket or attachment change records: from the credential, never the body. */
export function changeAuthor(role: AccessRole | null, actor: Actor): string {
  return ticketAuthor(role === 'comment' ? { kind: 'comment' }
    : actor.user ? { kind: 'account', name: actor.user.name }
    : actor.legacy ? { kind: 'owner' } : { kind: 'edit' });
}
