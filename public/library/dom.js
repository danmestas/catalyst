/** Shared DOM, date/time formatting, and empty-state helpers for the Catalyst library. */

export const $ = id => document.getElementById(id);

export function node(tag, props = {}, ...children) {
  const n = Object.assign(document.createElement(tag), props);
  n.append(...children.filter(c => c != null));
  return n;
}

export function button(text, action, className = '') {
  const b = node('button', { type: 'button', textContent: text, className });
  b.addEventListener('click', action);
  return b;
}

export function message(id, text = '', tone = 'info') {
  $(id).textContent = text;
  $(id).hidden = !text;
  $(id).classList.toggle('is-error', !!text && tone === 'error');
}

export const initials = s => String(s || '').split(/[\s.@_-]+/).filter(Boolean).slice(0, 2).map(w => w[0].toUpperCase()).join('');

export function dateText(value) {
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? 'Unknown date' : d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
}

// Expiration is stored as UTC and shown in the browser's zone, with the zone named.
export function dateTimeText(value) {
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? 'Unknown date' : d.toLocaleString(undefined, { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' });
}

export const timeZoneName = () => Intl.DateTimeFormat().resolvedOptions().timeZone || 'local time';

export function exactDateText(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return 'Unknown date';
  return `${dateTimeText(value)} (${timeZoneName()}) · ${date.toISOString()}`;
}

export function localDateTimeValue(value) {
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return '';
  const pad = n => String(n).padStart(2, '0');
  // Seconds are kept so saving an untouched prefilled value cannot round them
  // away; the input carries step="1" to accept them.
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export function relativeDate(value) {
  const ms = Date.now() - new Date(value).getTime();
  if (!Number.isFinite(ms)) return 'Unknown date';
  if (ms < 60000) return 'Just now';
  if (ms < 3600000) return `${Math.floor(ms / 60000)}m ago`;
  if (ms < 86400000) return `${Math.floor(ms / 3600000)}h ago`;
  return dateText(value);
}

export function empty(title, text) {
  return node('div', { className: 'empty' }, node('h2', { textContent: title }), node('p', { textContent: text }));
}
