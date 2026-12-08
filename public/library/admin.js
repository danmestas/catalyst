/** Publications, People, Activity, and API Credentials views for the Catalyst library. */

import { $, button, dateText, dateTimeText, empty, initials, node, relativeDate } from './dom.js';

// What an exporter error means for the person, and what to do. The raw reason stays as detail.
const PUBLISH_HELP = 'https://github.com/danmestas/catalyst/blob/main/docs/self-hosting.md#public-snapshots-and-collaboration';

const EVENT_KIND = {
  publish: 'artifacts', delete: 'artifacts', expired: 'artifacts',
  'rotate-comment-link': 'artifacts', 'rotate-clean-link': 'artifacts', 'revoke-clean-link': 'artifacts',
  'create-short-link': 'artifacts', 'revoke-short-link': 'artifacts',
  archive: 'artifacts', restore: 'artifacts', rename: 'artifacts', transfer: 'artifacts',
  sharing_change: 'artifacts', expiration: 'artifacts',
  invite: 'people', invite_withdrawn: 'people', account_disabled: 'people', account_active: 'people',
  credential_create: 'credentials', credential_revoke: 'credentials', sign_in: 'sign-ins',
};
const EVENT_GLYPH = { artifacts: '▤', people: '✉', credentials: '⚿', 'sign-ins': '→', account_disabled: '⊘', account_active: '✓' };

function publicationUrl(value) {
  try {
    const url = new URL(value);
    return ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password ? url.href : null;
  } catch { return null; }
}

function publicationSize(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return 'Unknown size';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function publicationAdvice(error) {
  const e = String(error || '');
  if (/non-local .* resource/.test(e)) return 'The page loads something from another site: a script, style, image or font. Public pages cannot reach other sites. Bundle that file in the version and use a relative path.';
  if (/bare module import/.test(e)) return 'The page imports a module by bare name. Bundle the module and import it by a relative path.';
  if (/root-relative/.test(e)) return 'The page loads a file by a root-relative path starting with “/”. Use a document-relative path instead.';
  if (/private artifact runtime/.test(e)) return 'The page uses window.artifact, which public copies do not have. Remove that dependency, or keep the artifact private.';
  if (/frame or object/.test(e)) return 'The page embeds another page in a frame. Public pages cannot; include that content directly.';
  if (/missing (script|stylesheet|files)|Source blob is missing/.test(e)) return 'A file the page references is not in this version. Add it and publish again.';
  if (/no HTML document/.test(e)) return 'This version has no HTML page to publish.';
  if (/diagram/.test(e)) return 'A diagram on the page could not be rendered. Fix the diagram source and publish again.';
  if (/exceeds/.test(e)) return 'The prepared copy is over the 250 MiB limit. Remove or shrink large files and publish again.';
  if (/cancelled|timed out/.test(e)) return 'Publishing was interrupted before it finished. Publish again.';
  return 'Publishing failed. The reason is below.';
}

function personName(p) { return p.name && p.name !== p.email ? p.name : ''; }
function minutesLeft(seconds) { return `${Math.max(1, Math.ceil(seconds / 60))} min`; }
function inviteLinkState(p) {
  if (!p.inviteExpiresAt) return 'link expired';
  const left = (new Date(p.inviteExpiresAt).getTime() - Date.now()) / 1000;
  return left > 0 ? `link expires in ${minutesLeft(left)}` : 'link expired';
}
function personArtifacts(p) {
  const count = p.artifactCount;
  return node('a', {
    className: 'person-artifacts',
    href: '/?' + new URLSearchParams({ view: 'admin', ownerId: p.id }),
    textContent: Number.isFinite(count) ? `View ${count} artifact${count === 1 ? '' : 's'}` : 'View artifacts',
    ariaLabel: `View artifacts owned by ${personName(p) || p.email}`,
  });
}

function dayLabel(value) {
  const d = new Date(value), today = new Date();
  if (Number.isNaN(d.getTime())) return 'Unknown date';
  const days = Math.floor((new Date(today.getFullYear(), today.getMonth(), today.getDate()) - new Date(d.getFullYear(), d.getMonth(), d.getDate())) / 86400000);
  return days === 0 ? 'Today' : days === 1 ? 'Yesterday' : d.toLocaleDateString(undefined, { weekday: 'long', month: 'short', day: 'numeric' });
}

export function cliSetupGuide(notify) {
  const commands = [
    'git clone https://github.com/danmestas/catalyst.git',
    'cd catalyst',
    `export HTML_PUBLISHER_URL=${JSON.stringify(location.origin)}`,
    'export HTML_PUBLISHER_TOKEN="<your-personal-credential>"',
    'node scripts/publish-html.mjs --title "My artifact" page.html',
  ].join('\n');
  const copy = button('Copy setup example', async () => {
    try { await navigator.clipboard.writeText(commands); notify('Setup example copied. Replace the credential placeholder locally.'); }
    catch { notify('Clipboard unavailable. Select and copy the setup example.'); }
  });
  return node('section', { className: 'cli-guide' },
    node('h2', { textContent: 'Publish from your terminal' }),
    node('p', { className: 'muted', textContent: 'Use Node.js 22 or newer. Replace the placeholder with your personal credential and page.html with your file. Publishing does not require Go or TinyGo.' }),
    node('pre', {}, node('code', { textContent: commands })), copy,
    node('p', {}, node('a', { href: 'https://github.com/danmestas/catalyst/blob/main/docs/cli.md', target: '_blank', rel: 'noopener noreferrer', textContent: 'Full CLI instructions' })));
}

// Agents fetch pages shared with you as you: no viewer, no link token, just the credential.
export function agentReadGuide(notify) {
  const commands = [
    'export HAP_TOKEN="<your-read-only-credential>"',
    `curl -fsS -H "Authorization: Bearer $HAP_TOKEN" \\`,
    `  ${JSON.stringify(`${location.origin}/api/artifacts/<id>/files/index.html`)}`,
  ].join('\n');
  const copy = button('Copy agent example', async () => {
    try { await navigator.clipboard.writeText(commands); notify('Agent example copied. Replace the placeholders locally.'); }
    catch { notify('Clipboard unavailable. Select and copy the agent example.'); }
  });
  return node('section', { className: 'cli-guide' },
    node('h2', { textContent: 'Let your agents read pages shared with you' }),
    node('p', { className: 'muted', textContent: 'Create a read-only credential and give it to your agent as an environment variable. The agent can then read any page shared with your account, using the ID from the page address (/v/<id>). It cannot publish, comment or change anything. Revoke it here at any time.' }),
    node('pre', {}, node('code', { textContent: commands })), copy,
    node('p', {}, node('a', { href: '/llms.txt', target: '_blank', rel: 'noopener', textContent: 'Agent instructions (llms.txt)' })));
}

export function createAdminViews({
  api, getUser, getState, getNextCursor, getActivityEvents, viewerUrl, loadPage,
  notify, openDialog, confirmAction, openSuspend, resetPagination, writeUrl, KIND_LABELS,
}) {
  let publicationCleanupResult = '';

  function reset() {
    publicationCleanupResult = '';
  }

  function openPublication(item) {
    const version = String(item.checkin || '');
    const actions = node('div', { className: 'manage-actions' },
      node('a', { className: 'button-link', href: `${viewerUrl({ id: item.artifactId })}#@${encodeURIComponent(version)}`, textContent: 'View source version' }));
    if (item.status !== 'deleted') actions.append(button(item.status === 'live' ? 'Unpublish…' : 'Remove publication…', () => openUnpublish(item), 'danger'));
    openDialog(item.title || 'Untitled artifact', actions);
  }

  function openUnpublish(item) {
    const live = item.status === 'live';
    confirmAction(live ? 'Unpublish this public link?' : 'Remove this publication?',
      live ? `Unpublish “${item.title || 'Untitled artifact'}” and delete its copied public files? The public link will stop working. The original artifact and its history stay untouched. Copies already downloaded by others cannot be recalled.`
        : `Remove the ${item.status} publication for “${item.title || 'Untitled artifact'}” and delete any copied public files? The original artifact and its history stay untouched.`,
      live ? 'Unpublish and delete copied files' : 'Remove publication', async () => {
        await api(`/api/publications/${encodeURIComponent(item.id)}`, { method: 'DELETE' });
        notify('Publication removed. The public link is unavailable; the original artifact and history are unchanged.');
      }, true);
  }

  function openPublicationCleanup() {
    if (getUser()?.role !== 'owner') return;
    confirmAction('Clean up unpublished files?', 'Delete leftover copied files from failed or unpublished records, and builds older than one hour. Live public snapshots are never deleted. Original artifacts and their history stay untouched.', 'Clean up unpublished files', async () => {
      const result = await api('/api/publications/cleanup', { method: 'POST', body: {} });
      publicationCleanupResult = `Cleaned ${result.cleaned} publication${result.cleaned === 1 ? '' : 's'}.${result.remaining ? ' More publication records remain to check. Run cleanup again to continue.' : ' Cleanup complete.'}`;
      notify(publicationCleanupResult);
    });
  }

  function renderPublications(publications, append = false) {
    const user = getUser();
    const notice = node('p', { className: 'notice', textContent: 'Public files are independent copies. Deleting or expiring a private source does not unpublish them. Use this screen to unpublish a link and delete its copied files; the original artifact and its history stay untouched.' });
    const feedback = node('p', { className: 'notice', role: 'status', textContent: publicationCleanupResult, hidden: !publicationCleanupResult });
    if (!publications.length && !append) {
      $('content').replaceChildren(notice, feedback, empty('No published links yet', 'Public copies published from an artifact’s viewer will appear here.'));
      return;
    }
    const list = append ? $('content').querySelector('.publication-list') : node('div', { className: 'record-list publication-list', role: 'list' });
    if (!list) return;
    for (const item of publications) {
      const title = item.title || 'Untitled artifact';
      const version = String(item.checkin || '');
      const status = node('span', { className: `badge publication-status ${item.status === 'failed' ? 'publication-failed' : ''}`, textContent: { building: 'Building', live: 'Live', failed: 'Failed', deleted: 'Unpublished' }[item.status] || 'Unavailable' });
      const details = node('div', { className: 'publication-details' },
        node('h2', { textContent: title }), status,
        node('div', { className: 'publication-meta' },
          node('span', {}, 'Source version ', node('code', { textContent: version ? version.slice(0, 12) : 'Unknown', title: version })),
          node('span', { textContent: `${item.files} file${item.files === 1 ? '' : 's'} · ${publicationSize(item.bytes)}` }),
          node('time', { dateTime: item.createdAt, textContent: `Published ${dateText(item.createdAt)}`, title: item.createdAt })),
        user.role === 'owner' ? node('p', { className: 'publication-owner', textContent: `Owner: ${item.ownerName || item.ownerId}` }) : null);
      const more = button('⋯', () => openPublication(item), 'icon-button artifact-menu');
      more.setAttribute('aria-label', `Actions for ${title}`);
      const actions = node('div', { className: 'record-actions' }, more);
      const url = item.status === 'live' ? publicationUrl(item.url) : null;
      if (url) {
        details.append(node('a', { className: 'publication-url', href: url, target: '_blank', rel: 'noopener noreferrer', textContent: url, ariaLabel: `Open public link for ${title}` }));
        const copy = button('Copy public link', async () => {
          copy.disabled = true;
          try { await navigator.clipboard.writeText(url); notify('Public link copied.'); }
          catch { notify('Clipboard unavailable. Select and copy the public link.'); }
          finally { copy.disabled = false; }
        });
        actions.prepend(copy);
      } else {
        details.append(node('p', { className: 'publication-hint', textContent: item.status === 'building' ? 'Preparing copied files. Refresh to check progress.' : item.status === 'failed' ? 'Publishing failed. No public link is available.' : item.status === 'deleted' ? 'This public link has been unpublished.' : 'No public link is available.' }));
      }
      if (item.status === 'failed' && item.error) {
        details.append(node('div', { className: 'error' }, node('p', { textContent: publicationAdvice(item.error) }),
          node('details', {}, node('summary', { textContent: 'What the exporter said' }), node('code', { textContent: item.error })),
          node('a', { href: PUBLISH_HELP, target: '_blank', rel: 'noopener noreferrer', textContent: 'How public copies work' })));
      }
      list.append(node('article', { className: 'record publication-record', role: 'listitem' }, details, actions));
    }
    if (append) return;
    const refresh = button('Refresh published links', loadPage);
    $('content').replaceChildren(notice, feedback, list, node('div', { className: 'actions' }, refresh));
  }

  function resendInvitation(p) {
    if (p.resendAfter > 0) return notify(`A link went to ${p.email} recently. Resend in ${minutesLeft(p.resendAfter)}.`);
    confirmAction('Resend invitation?', `Send a fresh invitation to ${p.email}?`, 'Send invitation', async () => {
      await api('/api/invitations', { method: 'POST', body: { email: p.email, name: personName(p) } });
      notify('Invitation sent.');
    });
  }

  function withdrawInvitation(p) {
    confirmAction('Withdraw invitation?', `${p.email} will be removed and their sign-in link will stop working. You can invite them again later.`, 'Withdraw invitation', async () => {
      await api(`/api/people/${encodeURIComponent(p.id)}`, { method: 'DELETE' });
      notify('Invitation withdrawn.');
    }, true);
  }

  function openPerson(p) {
    const invited = p.status === 'invited', suspended = p.status === 'disabled';
    const details = node('dl', { className: 'details-grid' });
    for (const [label, value] of [
      ['Email', p.email],
      ['Status', invited ? 'Invited, not yet signed in' : suspended ? 'Suspended' : 'Active member'],
      ['Artifacts', Number.isFinite(p.artifactCount) ? `${p.artifactCount} current, including archived` : 'See inventory'],
      ['Last sign-in', p.lastSignInAt ? dateTimeText(p.lastSignInAt) : 'No recorded sign-in'],
    ]) {
      details.append(node('dt', { textContent: label }), node('dd', { textContent: value }));
    }
    const actions = node('div', { className: 'manage-actions' });
    if (!invited) actions.append(personArtifacts(p));
    if (invited) actions.append(button('Resend invitation', () => resendInvitation(p)), button('Withdraw invitation', () => withdrawInvitation(p)));
    actions.append(button(suspended ? 'Reactivate account' : 'Suspend account', () => openSuspend(p), suspended ? '' : 'danger'));
    openDialog(personName(p) || p.email, details, actions);
  }

  function personRow(p) {
    const owner = p.role === 'owner', invited = p.status === 'invited', suspended = p.status === 'disabled';
    const name = personName(p);
    const detail = [name ? p.email : '', invited ? `${p.createdAt ? `Invitation sent ${dateText(p.createdAt)}` : 'Invitation pending'} · ${inviteLinkState(p)}` : ''].filter(Boolean).join(' · ');
    const row = node('div', { className: `record person${suspended ? ' is-suspended' : ''}` },
      node('span', { className: 'avatar', ariaHidden: 'true', textContent: initials(name || p.email) }),
      node('div', { className: 'identity' }, node('strong', { textContent: name || p.email }), detail ? node('small', { textContent: detail }) : null),
      node('span', { className: `state ${owner ? 'owner' : invited ? 'invited' : suspended ? 'disabled' : 'active'}`, textContent: owner ? 'Instance owner' : invited ? 'Invited · not yet signed in' : suspended ? 'Suspended' : 'Active' }));
    row.dataset.personId = p.id;
    if (!invited) row.querySelector('.identity').append(node('small', { className: 'person-signin', textContent: p.lastSignInAt ? `Last sign-in ${dateTimeText(p.lastSignInAt)}` : 'No recorded sign-in' }));
    const actions = node('div', { className: 'record-actions' });
    if (!invited) actions.append(personArtifacts(p));
    if (!owner) {
      if (invited) {
        const resend = button(p.resendAfter > 0 ? `Resend in ${minutesLeft(p.resendAfter)}` : 'Resend', () => resendInvitation(p), 'linkish');
        resend.disabled = p.resendAfter > 0;
        if (p.resendAfter > 0) resend.title = 'A link was sent recently. Wait before sending another.';
        actions.append(resend, button('Withdraw', () => withdrawInvitation(p), 'linkish'));
      }
      const more = button('⋯', () => openPerson(p), 'icon-button');
      more.setAttribute('aria-label', `Actions for ${name || p.email}`);
      actions.append(more);
    }
    if (actions.childElementCount) row.append(actions);
    return row;
  }

  function renderPeople(users) {
    if (!users.length) return $('content').replaceChildren(empty('No matching people', 'Try a different name or email, or clear your search.'));
    const members = users.filter(p => p.role === 'owner' || p.status === 'active');
    const invited = users.filter(p => p.role !== 'owner' && p.status === 'invited');
    const suspended = users.filter(p => p.role !== 'owner' && p.status === 'disabled');
    const groups = [['Members', members], ['Invitations', invited], ['Suspended', suspended]].filter(([, list]) => list.length);
    $('content').replaceChildren(...groups.map(([name, list]) => node('section', { className: 'people-group' },
      node('h2', { className: 'group-head' }, name, node('small', { textContent: String(list.length) })),
      node('div', { className: 'record-list' }, ...list.map(personRow)))));
  }

  function eventSentence(e) {
    const artifact = e.artifactId && !['delete', 'expired'].includes(e.action) ? node('a', { href: viewerUrl({ id: e.artifactId }), textContent: e.artifactTitle || 'an artifact' }) : (e.artifactTitle || 'an artifact');
    const target = e.target || '';
    if (e.action === 'expiration') {
      if (e.details && Object.hasOwn(e.details, 'expiresAt')) {
        if (e.details.expiresAt === null) return ['removed the expiration of ', artifact];
        if (!Number.isNaN(new Date(e.details.expiresAt).getTime())) return ['set the expiration of ', artifact, ' to ', dateTimeText(e.details.expiresAt)];
      }
      return ['changed the expiration of ', artifact, ' (deadline not recorded)'];
    }
    const verbs = {
      publish: ['published ', artifact], delete: ['deleted ', artifact], expired: ['expired ', artifact, ' and moved it to the recycle bin'], delete_forever: ['deleted forever ', artifact], bin_restore: ['restored ', artifact, ' from the recycle bin'], dormant: ['made ', artifact, ' dormant after it went quiet'], woke: ['woke ', artifact], wake_failed: ['could not wake ', artifact, ': its archive did not restore'], dormancy_report: ['ran the dormancy pass'], purged: ['purged ', artifact, ' from the recycle bin after 30 days'],
      'rotate-comment-link': ['rotated the comment link for ', artifact],
      'rotate-clean-link': ['created or rotated the clean read link for ', artifact],
      'revoke-clean-link': ['disabled the clean read link for ', artifact],
      'create-short-link': ['created a short link for ', artifact],
      'revoke-short-link': ['revoked a short link for ', artifact],
      invite: ['invited ', target || 'someone'], invite_withdrawn: ['withdrew the invitation to ', target || 'someone'], archive: ['archived ', artifact], restore: ['restored ', artifact], rename: ['renamed ', artifact],
      transfer: ['transferred ', artifact], sharing_change: ['changed who can open ', artifact], expiration: ['changed the expiration of ', artifact], sign_in: ['signed in'],
      account_disabled: ['suspended ', target || 'an account'], account_active: ['reactivated ', target || 'an account'],
      credential_create: ['created an API credential'], credential_revoke: ['revoked an API credential'],
    };
    return verbs[e.action] || [String(e.action || '').replaceAll('_', ' ')];
  }

  function renderActivity() {
    const state = getState();
    const nextCursor = getNextCursor();
    const events = getActivityEvents();
    const filter = node('div', { className: 'event-filter', role: 'group', ariaLabel: 'Show' }, ...Object.entries(KIND_LABELS).map(([kind, label]) => {
      const b = button(label, () => { if (state.kind === kind) return; state.kind = kind; resetPagination(); writeUrl(); loadPage(); });
      b.setAttribute('aria-pressed', String(state.kind === kind));
      return b;
    }));
    const noun = state.kind === 'all' ? 'event' : `${KIND_LABELS[state.kind].toLowerCase().replace(/s$/, '')} event`;
    $('pagination').hidden = !nextCursor;
    $('more').hidden = !nextCursor;
    $('more').textContent = 'Show older events';
    $('shown').textContent = `${events.length} ${noun}${events.length === 1 ? '' : 's'} shown`;
    if (!events.length) {
      $('result-status').textContent = 'No events';
      const searching = state.q || state.kind !== 'all';
      return $('content').replaceChildren(filter, empty(searching ? 'No matching activity' : 'No activity yet', searching ? 'Try a different person or artifact, change the event kind, or clear your filters.' : 'Artifact changes, invitations, account changes and sign-ins will appear here.'));
    }
    const out = [filter];
    let day = '', list = null;
    for (const e of events) {
      const label = dayLabel(e.createdAt);
      if (label !== day) {
        day = label;
        out.push(node('h2', { className: 'day-head', textContent: label }));
        list = node('div', { className: 'record-list', role: 'list' });
        out.push(list);
      }
      const kind = EVENT_KIND[e.action] || 'artifacts';
      const entry = node('div', { className: `event${kind === 'sign-ins' ? ' quiet' : ''}`, role: 'listitem' },
        node('span', { className: 'ico', ariaHidden: 'true', textContent: EVENT_GLYPH[e.action] || EVENT_GLYPH[kind] }),
        node('span', {}, node('strong', { textContent: e.actorName || (e.action === 'expired' ? 'System' : 'Account') }), ' ', ...eventSentence(e)),
        node('time', { dateTime: e.createdAt, textContent: relativeDate(e.createdAt), title: new Date(e.createdAt).toLocaleString() }));
      entry.dataset.action = e.action;
      list.append(entry);
    }
    $('content').replaceChildren(...out);
    $('result-status').textContent = `${events.length}${nextCursor ? '+' : ''} ${noun}${events.length === 1 && !nextCursor ? '' : 's'} · newest first`;
  }

  function renderCredentials(credentials) {
    if (!credentials.length) {
      return $('content').replaceChildren(
        empty('Publish or read as yourself', 'Create a named API credential for your CLI or your agents. The secret is displayed only once.'),
        cliSetupGuide(notify),
        agentReadGuide(notify),
      );
    }
    const list = node('div', { className: 'record-list' });
    for (const c of credentials) {
      list.append(node('div', { className: 'record' },
        node('div', { className: 'identity' }, node('strong', { textContent: c.name }), node('small', { textContent: `${c.access === 'read' ? 'Read only' : 'Full access'} · Created ${dateText(c.createdAt)}` })),
        button('Revoke', () => confirmAction('Revoke credential?', `Any CLI using “${c.name}” will lose access immediately. This cannot be undone.`, 'Revoke credential', async () => {
          await api(`/api/credentials/${encodeURIComponent(c.id)}`, { method: 'DELETE' });
          notify('Credential revoked.');
        }, true))));
    }
    $('content').replaceChildren(list, cliSetupGuide(notify), agentReadGuide(notify));
  }

  return { reset, renderPublications, openPublicationCleanup, renderPeople, renderActivity, renderCredentials };
}
