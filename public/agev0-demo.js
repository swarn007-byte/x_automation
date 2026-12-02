import { element, sourceDetails } from './agev0-sources.js';
import { createLibrary } from './agev0-library.js';

const get = id => document.getElementById(id);
const thread = get('demo-thread');
const studio = get('demo-review');
const reset = get('demo-reset');
const activity = get('demo-status');
const drafts = new Map();
const sent = new Map();
let sample, active, pending, generation = 0;

createLibrary(get('add-docs'), 'demo', () => {
  if (!sample) return;
  generation++;
  drafts.clear();
  active = pending = null;
  renderThread();
  renderStudio();
});

async function load(path, body) {
  const response = await fetch('/api/agev0/demo' + path, body ? {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
  } : undefined);
  if (!response.ok) throw Error('Try opening the demo again.');
  return response.json();
}

function person(handle, initials, kind, time) {
  const row = element('div', undefined, 'person');
  row.append(element('span', initials, 'avatar ' + kind), element('strong', '@' + handle));
  if (time) row.append(element('time', time));
  return row;
}

function renderThread() {
  const original = element('article', undefined, 'original');
  original.append(person('orbit_builds', 'O', 'author'), element('p', sample.post.text));
  thread.replaceChildren(original);
  for (const comment of sample.comments) {
    const item = element('article', undefined, 'comment' + (comment.parentId ? ' nested' : ''));
    item.id = 'sample-' + comment.id;
    if (active === comment.id) item.setAttribute('aria-current', 'true');
    item.append(person(comment.handle, comment.initials, comment.initials === 'A' ? 'alt' : '', comment.time));
    if (comment.parentId) item.append(element('small', 'Follow-up in thread', 'comment-parent'));
    item.append(element('p', comment.text));
    const actions = element('div', undefined, 'comment-actions');
    const button = element('button', drafts.has(comment.id) || sent.has(comment.id) ? 'Open reply' : 'Draft with Agev0', 'draft-button');
    button.type = 'button';
    button.disabled = pending === comment.id;
    button.addEventListener('click', () => selectComment(comment));
    actions.append(button);
    const label = sent.has(comment.id) ? 'Sent in demo' : drafts.get(comment.id)?.status === 'review' ? 'Needs your reply' : undefined;
    if (label) actions.append(element('span', label, 'comment-status'));
    item.append(actions);
    thread.append(item);
    const reply = sent.get(comment.id);
    if (reply) {
      const preview = element('article', undefined, 'sent-reply');
      preview.append(element('strong', 'You'), element('p', reply.text), element('span',
        reply.status === 'draft' ? 'Sent by you · Drafted by Agev0' : 'Sent by you · Manual reply', 'sent-meta'));
      if (reply.sources.length && reply.status === 'draft') preview.append(sourceDetails(reply.sources));
      thread.append(preview);
    }
  }
}

function renderStudio(focus = false) {
  if (!active) {
    const empty = element('div', undefined, 'review-empty');
    empty.append(element('h3', 'Choose a comment'), element('p', 'Agev0 checks your source posts. You can review the evidence before sending.'));
    studio.replaceChildren(empty);
    return;
  }
  const comment = sample.comments.find(entry => entry.id === active);
  const result = drafts.get(active);
  const reply = sent.get(active);
  const heading = element('h3', 'Replying to @' + comment.handle);
  heading.tabIndex = -1;
  studio.replaceChildren(heading, element('p', comment.text));
  if (reply) {
    studio.append(element('span', 'Sent in demo', 'review-badge'), element('p', reply.text));
    if (reply.status === 'draft') studio.append(sourceDetails(reply.sources));
  } else if (!result) {
    studio.append(element('p', pending === active ? 'Looking for relevant posts…' : 'Choose Draft with Agev0 to try again.'));
  } else {
    const flag = result.status === 'review';
    const badge = element('span', flag ? 'Needs your reply' : 'Source-backed draft', 'review-badge' + (flag ? ' attention' : ''));
    studio.append(badge);
    if (result.notice) studio.append(element('p', result.notice));
    if (flag) studio.append(element('p', result.reason));
    if (result.sources.length) studio.append(sourceDetails(result.sources, 'View source' + (result.sources.length > 1 ? 's' : '')));

    const form = element('form');
    const label = element('label', flag ? 'Write your reply' : 'Review and edit', 'reply-label');
    label.htmlFor = 'demo-text';
    const field = element('textarea', undefined, 'reply-draft');
    field.id = 'demo-text';
    field.required = true;
    field.maxLength = 280;
    field.value = result.text || '';
    const footer = element('div', undefined, 'review-footer');
    const button = element('button', 'Send demo reply', 'send-button');
    const count = element('span', field.value.length + ' / 280');
    field.addEventListener('input', () => {
      result.text = field.value;
      count.textContent = field.value.length + ' / 280';
    });
    footer.append(count, button);
    form.append(label, field, footer);
    form.addEventListener('submit', event => {
      event.preventDefault();
      const text = field.value.trim();
      if (!text) return field.focus();
      sent.set(comment.id, { ...result, text });
      renderThread();
      renderStudio(true);
    });
    studio.append(form);
  }
  if (focus) heading.focus();
}

async function selectComment(comment) {
  if (pending === comment.id) return;
  const version = ++generation;
  active = comment.id;
  pending = drafts.has(active) ? null : active;
  renderThread();
  renderStudio(true);
  if (!pending) return;
  try {
    const result = await load('/draft', { commentId: comment.id });
    if (version !== generation) return;
    drafts.set(comment.id, result);
  } catch (error) {
    if (version === generation) drafts.set(comment.id, { status: 'review', sources: [], reason: error.message });
  } finally {
    if (version === generation) {
      pending = null;
      renderThread();
      renderStudio(true);
    }
  }
}

reset.addEventListener('click', () => {
  generation++;
  drafts.clear();
  sent.clear();
  active = pending = null;
  get('demo-library').open = false;
  renderThread();
  renderStudio();
});

try {
  reset.disabled = true;
  sample = await load('');
  get('thread-count').textContent = sample.comments.length + ' comments';
  get('source-count').textContent = (sample.profile.length + 1) + ' posts';
  get('demo-library-list').replaceChildren(...[sample.post, ...sample.profile].map(source => {
    const item = element('li');
    item.append(element('strong', source.label), element('p', source.text));
    return item;
  }));
  reset.disabled = false;
  renderThread();
  renderStudio();
} catch (error) {
  activity.textContent = error.message;
  activity.hidden = false;
}
