import { sourceDetails } from './agev0-sources.js';

const get = selector => document.querySelector(selector);
const make = (tag, text, className) => {
  const element = document.createElement(tag);
  element.textContent = text;
  if (className) element.className = className;
  return element;
};

export function createInbox(api) {
  const toggle = get('#inbox-toggle');
  const badge = get('#inbox-count');
  const panel = get('#inbox');
  const list = get('#inbox-list');
  const summary = get('#inbox-summary');
  const dm = get('#inbox-dms');
  const track = get('#track-comment');
  const toast = get('#inbox-toast');
  const toastOpen = get('#toast-open');
  const chat = get('#chat-thread');
  const form = get('#chat-form');
  const field = get('#chat-text');
  const follow = get('#chat-follow');
  const feedback = get('#chat-status');
  const assistant = get('#chat-agev0');
  let currentAccount, active, timer, pending, toastId, publicOnly, replyTo, provider, publicError;
  let draftWork, hydrated = false;
  let rows = [], replyChecks = [], notified = new Set(), enabled = false, generation = 0;

  const name = entry => entry.handle ? '@' + entry.handle : 'X user ' + entry.authorId;
  const title = thread => {
    const post = thread.publishedPost || (thread.waiting && thread.messages[0]);
    return post ? post.text.replace(/\s+/g, ' ').trim().slice(0, 60) || 'Your X post' : name(thread);
  };
  const type = thread => thread.kind === 'dm' ? 'Direct message' : thread.publishedPost ? 'Replies to your post' : 'Public reply';
  const threadStatus = thread => {
    const postId = thread.publishedPost?.id || (thread.waiting && thread.messages[0].id);
    const failedThread = replyChecks.find(check => !check.ok && check.postIds.includes(postId));
    if (thread.kind === 'public' && (publicError || failedThread)) {
      const reason = (failedThread?.status ?? publicError) === 402 ? 'Reply sync blocked by billing' : 'Reply sync unavailable';
      return thread.targetId ? type(thread) + ' · ' + reason : reason;
    }
    if (thread.targetId) return type(thread);
    const rootId = thread.publishedPost?.id;
    return rootId && thread.messages.some(message => message.outgoing && message.id !== rootId)
      ? 'Your reply synced' : 'Waiting for reply';
  };
  const route = (id, action) => '/api/inbox/threads/' + encodeURIComponent(id) + '/' + action;
  const current = () => rows.find(thread => thread.id === active);

  function show(open) {
    panel.hidden = !open;
    toggle.setAttribute('aria-expanded', String(open));
    ['.hero', '#discovery', '#results', '#status'].forEach(selector => { get(selector).hidden = open; });
    if (open) get('#inbox-heading').focus();
    else toggle.focus();
  }

  function renderDraft() {
    const detailsOpen = assistant.querySelector('details[data-retrieval]')?.open;
    assistant.hidden = !draftWork;
    assistant.replaceChildren();
    if (!draftWork) return;
    const { result } = draftWork;
    const title = result?.status === 'draft' ? 'Agev0 draft · Review before sending'
      : result ? 'Needs your reply' : 'Agev0 is looking for sources…';
    assistant.append(make('strong', title));
    if (result?.reason) assistant.append(make('p', result.reason));
    if (result?.notice) assistant.append(make('p', result.notice));
    if (result?.status === 'draft' && !draftWork.applied) {
      assistant.append(make('p', result.text));
      const use = make('button', 'Use draft');
      use.type = 'button';
      use.addEventListener('click', () => {
        field.value = result.text;
        draftWork.applied = true;
        renderDraft();
        field.focus();
      });
      assistant.append(use);
    }
    if (result?.postContext) assistant.append(make('p', result.postContext));
    if (result?.generation) assistant.append(make('p', result.generation));
    if (result?.retrieved?.length) {
      const details = sourceDetails(result.retrieved, 'Retrieved excerpts');
      details.dataset.retrieval = 'true';
      details.open = detailsOpen ?? true;
      assistant.append(details);
    }
    if (result?.sources?.length) assistant.append(sourceDetails(result.sources, 'Sources used'));
  }

  function chooseReply(id) {
    if (replyTo !== id && draftWork) field.value = '';
    if (replyTo !== id) draftWork = undefined;
    replyTo = id;
    feedback.textContent = '';
  }

  async function generateDraft(thread, message) {
    chooseReply(message.id);
    const work = draftWork = { threadId: thread.id, targetId: message.id };
    render();
    assistant.focus();
    try {
      work.result = await api(route(thread.id, 'draft'), { targetId: message.id });
    } catch (error) {
      work.result = { status: 'review', reason: error.message };
    }
    if (draftWork !== work || active !== thread.id) return;
    if (work.result.status === 'draft' && !field.value.trim()) {
      field.value = work.result.text;
      work.applied = true;
    }
    render();
  }

  function render() {
    const unread = rows.reduce((count, thread) => count + thread.unread, 0);
    badge.textContent = unread;
    badge.hidden = unread === 0;
    list.replaceChildren(...rows.map(thread => {
      const item = make('li', '');
      const button = make('button', '', 'conversation');
      button.type = 'button';
      button.setAttribute('aria-current', String(thread.id === active));
      button.append(make('strong', title(thread)), make('span', threadStatus(thread) + (thread.unread ? ' · ' + thread.unread + ' new' : '')));
      button.addEventListener('click', () => openThread(thread.id));
      item.append(button);
      return item;
    }));
    const thread = current();
    const blockedByBilling = publicError === 402;
    const empty = get('#chat-empty');
    empty.querySelector('h3').textContent = rows.length ? 'No conversation selected'
      : blockedByBilling ? 'Public reply sync blocked by billing'
      : publicError ? 'Couldn’t load public replies' : 'No conversations yet';
    empty.querySelector('p').textContent = rows.length ? 'Choose a conversation to see its replies.'
      : blockedByBilling && provider === 'treg' ? 'Check credits in the Treg workspace for @' + currentAccount?.username + '.'
      : blockedByBilling ? 'Check the credits for your connected X app.'
      : publicError ? 'Check the provider error shown in the Inbox sidebar.'
      : 'Posts and replies will appear here as they sync.';
    get('#inbox-help').hidden = provider !== 'treg' ||
      !(blockedByBilling || replyChecks.some(check => check.status === 402));
    chat.hidden = !thread;
    get('#chat-empty').hidden = Boolean(thread);
    if (!thread) return;
    get('#chat-title').textContent = title(thread);
    get('#chat-kind').textContent = threadStatus(thread);
    const targetId = replyTo || (!thread.publishedPost && thread.targetId);
    const target = thread.messages.find(message => message.id === targetId);
    form.hidden = !target;
    renderDraft();
    follow.hidden = publicOnly || thread.waiting || Boolean(thread.publishedPost);
    follow.textContent = thread.follow || 'Follow';
    follow.disabled = Boolean(thread.follow) || follow.dataset.busy === 'true';
    field.maxLength = thread.kind === 'dm' ? 10000 : 280;
    get('#chat-label').textContent = (thread.kind === 'dm' ? 'Message' : 'Reply') + ' as @' + currentAccount.username;
    get('#chat-target').textContent = thread.kind === 'public' && target
      ? 'Replying to ' + name(target) + ': ' + target.text : '';
    const messages = get('#chat-messages');
    const atBottom = messages.scrollHeight - messages.scrollTop - messages.clientHeight < 64;
    const history = thread.publishedPost
      ? [thread.publishedPost, ...thread.messages.filter(message => message.id !== thread.publishedPost.id)]
      : thread.messages;
    const byId = new Map(history.map(message => [message.id, message]));
    messages.replaceChildren(...history.map(message => {
      const bubble = make('article', '', 'bubble' + (message.outgoing ? ' outgoing' : ''));
      bubble.append(make('strong', message.outgoing ? 'You' : name(message.authorId ? message : thread)));
      const parent = byId.get(message.parentId);
      if (parent && parent.id !== thread.publishedPost?.id) {
        bubble.append(make('small', 'In reply to ' + (parent.outgoing ? 'you' : name(parent))));
      }
      if (message.text) bubble.append(make('p', message.text));
      if (message.agev0) {
        bubble.append(make('small', 'Sent by you · Drafted by Agev0' + (message.agev0.edited ? ' · Edited' : ''), 'agev0-audit'));
        bubble.append(sourceDetails(message.agev0.sources));
      }
      if (message.url) {
        const link = make('a', thread.waiting ? 'View post on X' : 'View on X');
        link.href = message.url;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        bubble.append(link);
      }
      if (thread.kind === 'public' && !message.outgoing) {
        const choose = make('button', 'Reply', 'message-reply');
        choose.type = 'button';
        choose.setAttribute('aria-pressed', String(message.id === targetId));
        choose.addEventListener('click', () => {
          chooseReply(message.id);
          render();
          field.focus();
        });
        bubble.append(choose);
        if (thread.publishedPost) {
          const selected = draftWork?.threadId === thread.id && draftWork.targetId === message.id;
          const draft = make('button', selected && !draftWork.result ? 'Drafting…' : '✦ Draft with Agev0', 'message-reply agev0-action');
          draft.type = 'button';
          draft.disabled = selected && !draftWork.result;
          draft.addEventListener('click', () => generateDraft(thread, message));
          bubble.append(draft);
          if (selected && draftWork.result) {
            bubble.append(make('small', draftWork.result.status === 'draft' ? 'Draft ready' : 'See draft panel'));
          }
        }
      }
      return bubble;
    }));
    if (atBottom) messages.scrollTop = messages.scrollHeight;
  }

  function showInboxData(data) {
    const waiting = data.waiting.map(post => ({
      id: 'waiting-' + post.id, kind: 'public', waiting: true,
      messages: [post], unread: 0, updated: post.date
    }));
    const selectedPost = current()?.waiting ? current().messages[0].id : null;
    rows = [...data.threads, ...waiting].sort((a, b) => b.updated.localeCompare(a.updated));
    if (selectedPost && !current()) {
      active = rows.find(thread => thread.publishedPost?.id === selectedPost)?.id;
    }
    enabled = data.dms;
    dm.textContent = enabled ? 'Pause DM inbox' : 'Enable DM inbox';
    publicError = data.publicError;
    replyChecks = data.replyChecks || [];
    const issues = data.issues.map(issue => {
      if (issue.startsWith('Public replies:') && publicError === 402 && provider === 'treg') {
        return 'Public replies (HTTP 402): See Reply sync details.';
      }
      if (issue.startsWith('DM inbox:') && data.dmError === 403) {
        return 'DMs (HTTP 403): Grant direct-message access in the connected provider, or pause the DM inbox.';
      }
      return issue;
    });
    if (!publicError && replyChecks.some(check => !check.ok)) issues.push('Some reply searches failed. See Reply sync details.');
    const inboxStatus = issues.join(' · ') || 'Listening for replies to @' + currentAccount.username +
      (data.tracked ? ' · ' + data.tracked + ' pinned' : '');
    const sync = data.sourceSync;
    const sourceStatus = sync?.status === 'failed' ? 'Agev0 source sync couldn’t finish' +
      (sync.code ? ' (HTTP ' + sync.code + ')' : '') + '.'
      : sync?.status === 'scanning' ? 'Agev0 is catching up on X sources.'
      : sync?.status === 'watching' ? 'Agev0 is watching for new X posts and replies.'
      : sync ? (sync.persistent ? 'Agev0 X sources synced.' : 'Agev0 X sources synced for this session.') : '';
    const storage = data.storage === 'session' ? 'Inbox history is session-only. Set AGEV0_DATABASE_URL to keep public chats.'
      : data.storage === 'unavailable' ? 'Saved Inbox history is temporarily unavailable.' : '';
    summary.replaceChildren(...[inboxStatus, sourceStatus, storage].filter(Boolean).map(text => make('span', text)));
    const details = get('#inbox-reply-checks');
    details.hidden = !replyChecks.length;
    details.querySelector('ul').replaceChildren(...replyChecks.map(check => {
      const item = make('li', '');
      const outcome = check.ok ? check.count + (check.count === 1 ? ' result returned' : ' results returned')
        : check.status ? 'HTTP ' + check.status : 'Request failed';
      item.append(make('strong', check.label + ' · ' + outcome));
      if (check.billing) {
        item.append(make('span', check.billing.reason), make('span', check.billing.workspace));
        if (check.billing.requestId) item.append(make('span', 'Request ID: ' + check.billing.requestId));
      }
      return item;
    }));
    const newItems = rows.filter(thread => thread.unread && !notified.has(thread.targetId));
    for (const thread of newItems) notified.add(thread.targetId);
    if (newItems.length) {
      const latest = newItems[0];
      toastId = latest.id;
      const sender = latest.messages.find(message => message.id === latest.targetId) || latest;
      toastOpen.textContent = name(sender) + (latest.kind === 'dm' ? ' sent you a DM'
        : latest.publishedPost ? ' replied to your post' : ' replied to your comment');
      if (newItems.length > 1) toastOpen.textContent += ' · +' + (newItems.length - 1);
      toast.hidden = false;
    }
    render();
  }

  async function refresh(live = true, manual = false) {
    const version = generation;
    if (!currentAccount || pending === version) return;
    pending = version;
    const button = get('#inbox-refresh');
    if (live) button.disabled = true;
    try {
      if (live && !hydrated) {
        const saved = await api('/api/inbox').catch(() => null);
        if (version !== generation) return;
        if (saved) {
          hydrated = true;
          showInboxData(saved);
        }
      }
      const data = await api('/api/inbox' + (live ? '?refresh=1' : '') + (manual ? '&manual=1' : ''));
      if (version !== generation) return;
      hydrated = true;
      showInboxData(data);
    } catch (error) {
      if (version === generation) summary.textContent = error.message;
    } finally {
      if (pending === version) {
        pending = null;
        button.disabled = false;
      }
    }
  }

  async function openThread(id) {
    const next = rows.find(thread => thread.id === id);
    if (!next) return;
    if (active !== id) {
      field.value = '';
      replyTo = null;
      draftWork = undefined;
      feedback.textContent = '';
    }
    active = id;
    show(true);
    toast.hidden = true;
    render();
    if (!next.targetId) return;
    const version = generation;
    try {
      await api(route(id, 'read'), { targetId: next.targetId });
      if (version === generation) await refresh(false);
    } catch (error) {
      if (version === generation) feedback.textContent = error.message;
    }
  }

  toggle.onclick = () => { show(panel.hidden); if (!panel.hidden) refresh(); };
  get('#inbox-back').onclick = () => show(false);
  get('#inbox-refresh').onclick = () => refresh(true, true);
  toastOpen.onclick = () => openThread(toastId);
  get('#toast-dismiss').onclick = () => { toast.hidden = true; };
  track.addEventListener('submit', async event => {
    event.preventDefault();
    const button = track.querySelector('button');
    button.disabled = true;
    try {
      const result = await api('/api/inbox/track', { comment: get('#comment-link').value });
      track.reset();
      await refresh();
      if (result.threadId) await openThread(result.threadId);
    } catch (error) { summary.textContent = error.message; }
    finally { button.disabled = false; }
  });
  dm.onclick = async () => {
    dm.disabled = true;
    try {
      await api('/api/inbox/dm-access', { enabled: !enabled });
      await refresh();
    } catch (error) { summary.textContent = error.message; }
    finally { dm.disabled = false; }
  };
  field.addEventListener('input', () => {
    const thread = current();
    if (thread?.kind === 'public' && !replyTo && field.value.trim()) replyTo = thread.targetId;
  });
  form.addEventListener('submit', async event => {
    event.preventDefault();
    const thread = current();
    const version = generation;
    if (!thread) return;
    const button = form.querySelector('button');
    button.disabled = true;
    try {
      const targetId = replyTo || (!thread.publishedPost && thread.targetId);
      if (!targetId) return;
      const draftId = draftWork?.applied && draftWork.targetId === targetId ? draftWork.result.id : undefined;
      await api(route(thread.id, 'reply'), { text: field.value, targetId, draftId });
      if (active === thread.id && version === generation) {
        field.value = '';
        replyTo = null;
        draftWork = undefined;
        renderDraft();
        feedback.textContent = 'Sent on X.';
      }
      if (version === generation) await refresh(false);
    } catch (error) {
      if (active === thread.id && version === generation) feedback.textContent = error.message;
    } finally { button.disabled = false; }
  });
  follow.onclick = async () => {
    const thread = current();
    const version = generation;
    if (!thread) return;
    follow.dataset.busy = 'true';
    follow.disabled = true;
    try {
      await api(route(thread.id, 'follow'), {});
      if (version === generation) await refresh(false);
    } catch (error) {
      if (active === thread.id && version === generation) feedback.textContent = error.message;
    } finally {
      delete follow.dataset.busy;
      if (version === generation) render();
    }
  };
  document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(); });

  return {
    refresh,
    open() {
      show(true);
      return refresh();
    },
    setAccount(account, nextProvider) {
      if (account === currentAccount && nextProvider === provider) return;
      currentAccount = account;
      provider = nextProvider;
      publicOnly = provider === 'twitterapi';
      publicError = undefined;
      replyChecks = [];
      get('#inbox-reply-checks').hidden = true;
      get('#inbox-reply-checks').open = false;
      hydrated = false;
      dm.hidden = publicOnly;
      get('#inbox-description').textContent = publicOnly ? 'Public replies on X.' : 'Public replies and direct messages on X.';
      generation++;
      clearInterval(timer);
      rows = [];
      notified = new Set();
      active = null;
      replyTo = null;
      draftWork = undefined;
      enabled = false;
      field.value = '';
      toast.hidden = true;
      toggle.hidden = !account;
      panel.hidden = true;
      toggle.setAttribute('aria-expanded', 'false');
      ['.hero', '#results', '#status'].forEach(selector => { get(selector).hidden = false; });
      render();
      if (account) {
        refresh();
        timer = setInterval(() => { if (!document.hidden) refresh(); }, 60_000);
      }
    }
  };
}
