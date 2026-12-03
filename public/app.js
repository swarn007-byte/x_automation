import { createInbox } from './inbox.js';
import { createPublisher } from './publishing.js';
import { createLibrary } from './agev0-library.js';
import { createSocialBot } from './socialbot.js';

const accountArea = document.querySelector('#account');
const searchForm = document.querySelector('#search');
const searchButton = document.querySelector('#search-button');
const results = document.querySelector('#results');
const status = document.querySelector('#status');
const addDocs = document.querySelector('#add-docs');
createLibrary(addDocs, 'live');
let account;
let provider;
let providers;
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
    headers: data instanceof FormData ? {} : { 'Content-Type': 'application/json' },
    body: data instanceof FormData ? data : JSON.stringify(data)
  });
  if (response.status === 204) return;
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw Object.assign(new Error(body.error || 'Request failed.'), { status: response.status });
  return body;
}

const inbox = createInbox(api);
const publisher = createPublisher(api, () => inbox.refresh(), () => inbox.open());
const socialBot = createSocialBot(api);
const connections = document.querySelector('#connections');
const discovery = document.querySelector('#discovery');
const headline = document.querySelector('#headline');
const intro = document.querySelector('#intro');
for (const [name, label] of [['treg', 'Treg'], ['twitterapi', 'TwitterAPI.io']]) {
  const button = document.querySelector('#' + name + '-connect');
  button.addEventListener('click', async () => {
    button.disabled = true;
    status.textContent = 'Opening ' + label + '…';
    try {
      ({ account } = await api('/api/' + name + '/connect', {}));
      provider = name;
      accountVersion++;
      status.textContent = '';
      renderAccount();
      document.querySelector('#query').focus();
    } catch (error) {
      status.textContent = error.message;
    } finally {
      button.disabled = false;
    }
  });
}

function renderProviders() {
  for (const name of ['direct', 'treg', 'twitterapi']) {
    const ready = Boolean(providers[name]);
    const badge = document.querySelector('#' + name + '-status');
    badge.textContent = ready ? (name === 'treg' ? 'Token set' : 'Configured') : 'Setup needed';
    badge.classList.toggle('ready', ready);
    document.querySelector('#' + name + '-setup').hidden = ready;
    document.querySelector('#' + name + '-connect').hidden = !ready;
  }
}

function renderAccount() {
  inbox.setAccount(account, provider);
  publisher.setAccount(account, provider);
  socialBot.setAccount(account);
  accountArea.replaceChildren();
  connections.hidden = Boolean(account);
  addDocs.hidden = !account;
  discovery.hidden = !account;
  headline.replaceChildren(document.createTextNode(account ? 'Find events on X' : 'Connect X'), element('span', '.'));
  intro.textContent = account
    ? 'Search recent posts and reply from your connected account.'
    : 'Connect your account to discover event posts and reply directly from your workspace.';
  searchButton.disabled = !account;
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
    const label = { treg: 'Treg', direct: 'Official X API', twitterapi: 'TwitterAPI.io' }[provider];
    accountArea.append(element('span', label, 'handle'), element('span', (provider === 'twitterapi' ? 'Configured: @' : '@') + account.username, 'identity'), disconnect);
    return;
  }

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
  const publish = element('button', 'Publish on X');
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
      const link = element('a', 'View published reply');
      link.href = result.url;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      feedback.replaceChildren(link);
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
  ({ providers, provider, account } = await api('/api/session'));
  renderProviders();
  renderAccount();
  const locationUrl = new URL(location.href);
  if (locationUrl.searchParams.has('auth')) {
    status.textContent = 'X connection did not complete. Try connecting again.';
    locationUrl.searchParams.delete('auth');
    history.replaceState(null, '', locationUrl);
  } else {
    status.textContent = '';
  }
} catch (error) {
  status.textContent = error.message;
}
