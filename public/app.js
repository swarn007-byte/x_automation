const accountArea = document.querySelector('#account');
const searchForm = document.querySelector('#search');
const searchButton = document.querySelector('#search-button');
const results = document.querySelector('#results');
const status = document.querySelector('#status');
const modeNote = document.querySelector('#mode-note');
let mode;
let account;
let accountVersion = 0;

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

async function api(path, data) {
  const response = await fetch(path, data === undefined ? {} : {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data)
  });
  if (response.status === 204) return;
  const body = await response.json();
  if (!response.ok) throw new Error(body.error || 'Request failed.');
  return body;
}

function renderAccount() {
  accountArea.replaceChildren();
  searchButton.disabled = !account;
  modeNote.hidden = mode !== 'demo';
  modeNote.textContent = 'Demo mode. Sample posts and replies stay in this prototype.';
  if (account) {
    const disconnect = element('button', 'Disconnect', 'secondary');
    disconnect.addEventListener('click', async () => {
      disconnect.disabled = true;
      try {
        await api('/api/disconnect', {});
        account = null;
        accountVersion++;
        results.replaceChildren();
        status.textContent = 'Account disconnected.';
        renderAccount();
      } catch (error) {
        status.textContent = error.message;
        disconnect.disabled = false;
      }
    });
    accountArea.append(element('span', '@' + account.username), disconnect);
    return;
  }
  if (mode === 'live') {
    const connect = element('a', 'Connect X', 'button');
    connect.href = '/auth/x';
    accountArea.append(connect);
    return;
  }
  const connect = element('button', 'Connect demo account');
  connect.addEventListener('click', async () => {
    connect.disabled = true;
    try {
      ({ account } = await api('/api/demo/connect', {}));
      accountVersion++;
      status.textContent = 'Demo account connected. Try a search.';
      renderAccount();
    } catch (error) {
      status.textContent = error.message;
      connect.disabled = false;
    }
  });
  accountArea.append(connect);
}

function renderPost(post) {
  const card = element('article', undefined, 'post');
  const head = element('div', undefined, 'post-head');
  const author = element('div');
  author.append(element('strong', post.name || 'X post'));
  if (post.username) author.append(element('span', '@' + post.username, 'handle'));
  head.append(author);
  if (post.url) {
    const link = element('a', 'Open on X');
    link.href = post.url;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    head.append(link);
  }
  const toggle = element('button', 'Reply', 'secondary');
  toggle.type = 'button';
  toggle.setAttribute('aria-expanded', 'false');
  const form = element('form', undefined, 'composer');
  form.hidden = true;
  const field = element('textarea');
  field.id = 'reply-' + post.id;
  field.required = true;
  field.maxLength = 280;
  const label = element('label', 'Reply as @' + account.username);
  label.htmlFor = field.id;
  const publish = element('button', mode === 'demo' ? 'Send demo reply' : 'Publish on X');
  const feedback = element('p', undefined, 'feedback');
  feedback.setAttribute('role', 'status');
  const actions = element('div', undefined, 'actions');
  actions.append(publish);
  form.append(label, field, actions, feedback);
  toggle.addEventListener('click', () => {
    form.hidden = !form.hidden;
    toggle.setAttribute('aria-expanded', String(!form.hidden));
    if (!form.hidden) field.focus();
  });
  form.addEventListener('submit', async event => {
    event.preventDefault();
    publish.disabled = true;
    feedback.textContent = 'Sending reply…';
    try {
      const result = await api('/api/replies', { targetId: post.id, text: field.value });
      if (result.demo) feedback.textContent = 'Demo reply accepted.';
      else {
        const link = element('a', 'View published reply');
        link.href = result.url;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        feedback.replaceChildren(link);
      }
      field.value = '';
    } catch (error) {
      feedback.textContent = error.message;
    } finally {
      publish.disabled = false;
    }
  });
  card.append(head, element('p', post.text, 'post-text'), toggle, form);
  return card;
}

searchForm.addEventListener('submit', async event => {
  event.preventDefault();
  if (!account || searchButton.disabled) return;
  const version = accountVersion;
  const query = document.querySelector('#query').value.trim();
  searchButton.disabled = true;
  results.replaceChildren();
  status.textContent = 'Searching…';
  try {
    const { posts } = await api('/api/posts?' + new URLSearchParams({ q: query }));
    if (version !== accountVersion) return;
    results.replaceChildren(...posts.map(renderPost));
    status.textContent = posts.length ? posts.length + (posts.length === 1 ? ' match' : ' matches') : 'No matching posts found.';
  } catch (error) {
    if (version === accountVersion) status.textContent = error.message;
  } finally {
    if (version === accountVersion) searchButton.disabled = !account;
  }
});

try {
  ({ mode, account } = await api('/api/session'));
  renderAccount();
  const locationUrl = new URL(location.href);
  if (locationUrl.searchParams.has('auth')) {
    status.textContent = 'X connection did not complete. Try connecting again.';
    locationUrl.searchParams.delete('auth');
    history.replaceState(null, '', locationUrl);
  } else if (!account) {
    status.textContent = 'Connect an account to start searching.';
  }
} catch (error) {
  status.textContent = error.message;
}
