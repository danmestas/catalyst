/** Shared DOM, time, dialog, and toast helpers for the Catalyst viewer. */

export const $ = id => document.getElementById(id);
export const shortId = uuid => uuid.slice(0, 10);

export function ago(iso) {
  const s = (Date.now() - new Date(iso).getTime()) / 1000;
  if (s < 45) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

export function submitOnModEnter(textarea, form) {
  textarea.addEventListener('keydown', e => {
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && !textarea.readOnly) {
      e.preventDefault();
      form.requestSubmit();
    }
  });
}

export function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    // Hyphenated names (aria-*, data-*) are attributes; property assignment would
    // create a stray JS field and leave an element with no accessible name.
    if (key.includes('-') || key.includes(':')) node.setAttribute(key, value);
    else node[key] = value;
  }
  node.append(...children.filter(c => c != null));
  return node;
}

export function dialogClose(dialog) {
  if (dialog.open) dialog.close();
}

export function localDateTimeValue(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const pad = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function confirmDialog({ title, body, confirmLabel, danger = false, typed = '' }) {
  return new Promise(resolve => {
    const dialog = $('confirmDialog');
    const form = $('confirmForm');
    const input = $('confirmTyped');
    const status = $('confirmStatus');
    const submit = $('confirmSubmit');
    $('confirmHeading').textContent = title;
    $('confirmBody').textContent = body;
    submit.textContent = confirmLabel;
    submit.className = danger ? 'danger' : 'primary';
    $('confirmTypedLabel').hidden = !typed;
    $('confirmTypedPrompt').textContent = typed ? `Type ${typed} to confirm` : '';
    input.required = !!typed;
    input.value = '';
    status.hidden = true;
    status.textContent = '';
    let settled = false;
    const finish = ok => {
      if (settled) return;
      settled = true;
      form.removeEventListener('submit', onSubmit);
      dialog.removeEventListener('close', onClose);
      if (dialog.open) dialogClose(dialog);
      resolve(ok);
    };
    const onSubmit = e => {
      e.preventDefault();
      if (typed && input.value.trim() !== typed) {
        status.textContent = `Type ${typed} to confirm.`;
        status.hidden = false;
        input.focus();
        return;
      }
      finish(true);
    };
    const onClose = () => finish(false);
    form.addEventListener('submit', onSubmit);
    dialog.addEventListener('close', onClose);
    dialog.showModal();
    $('confirmCancel').focus();
  });
}

/** A short message in the toast, without its "Show it" button. One still in progress (…) stays. */
let noticeTimer;
export function notice(text) {
  clearTimeout(noticeTimer);
  $('toastText').textContent = text;
  $('toastShow').hidden = true;
  $('toast').hidden = false;
  if (!text.endsWith('…')) noticeTimer = setTimeout(() => { $('toast').hidden = true; }, 6000);
}
