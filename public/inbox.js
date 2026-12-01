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
  let currentAccount, active, timer, pending, toastId, publicOnly, replyTo;
  let rows = [], notified = new Set(), enabled = false, generation = 0;

  const name = thread => thread.handle ? '@' + thread.handle : 'X user ' + thread.authorId;
  const type = thread => thread.kind === 'dm' ? 'Direct message' : thread.publishedPost ? 'Reply to your post' : 'Public reply';
  const route = (id, action) => '/api/inbox/threads/' + encodeURIComponent(id) + '/' + action;
  const current = () => rows.find(thread => thread.id === active);

  function show(open) {
    panel.hidden = !open;
    toggle.setAttribute('aria-expanded', String(open));
    ['.hero', '#discovery', '#results', '#status'].forEach(selector => { get(selector).hidden = open; });
    if (open) get('#inbox-heading').focus();
    else toggle.focus();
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
      button.append(make('strong', name(thread)), make('span', (thread.targetId ? type(thread) : 'Waiting for reply') + (thread.unread ? ' · ' + thread.unread + ' new' : '')));
      button.addEventListener('click', () => openThread(thread.id));
      item.append(button);
      return item;
    }));
    const thread = current();
    chat.hidden = !thread;
    get('#chat-empty').hidden = Boolean(thread);
    if (!thread) return;
    get('#chat-title').textContent = name(thread);
    get('#chat-kind').textContent = thread.targetId ? type(thread) : 'Waiting for reply';
    form.hidden = !thread.targetId;
    follow.hidden = publicOnly;
    follow.textContent = thread.follow || 'Follow';
    follow.disabled = Boolean(thread.follow) || follow.dataset.busy === 'true';
    field.maxLength = thread.kind === 'dm' ? 10000 : 280;
    get('#chat-label').textContent = (thread.kind === 'dm' ? 'Message' : 'Reply') + ' as @' + currentAccount.username;
    const target = thread.messages.find(message => message.id === (replyTo || thread.targetId));
    get('#chat-target').textContent = thread.kind === 'public' && target
      ? 'Replying to: ' + target.text : '';
    const messages = get('#chat-messages');
    const atBottom = messages.scrollHeight - messages.scrollTop - messages.clientHeight < 64;
    messages.replaceChildren(...thread.messages.map(message => {
      const bubble = make('article', '', 'bubble' + (message.outgoing ? ' outgoing' : ''));
      bubble.append(make('strong', message.outgoing ? 'You' : name(thread)), make('p', message.text));
      if (message.url) {
        const link = make('a', 'View on X');
        link.href = message.url;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        bubble.append(link);
      }
      if (thread.kind === 'public' && !message.outgoing) {
        const choose = make('button', 'Reply', 'message-reply');
        choose.type = 'button';
        choose.setAttribute('aria-pressed', String(message.id === (replyTo || thread.targetId)));
        choose.addEventListener('click', () => {
          replyTo = message.id;
          render();
          field.focus();
        });
        bubble.append(choose);
      }
      return bubble;
    }));
    if (atBottom) messages.scrollTop = messages.scrollHeight;
  }

  async function refresh(live = true) {
    const version = generation;
    if (!currentAccount || pending === version) return;
    pending = version;
    try {
      const data = await api('/api/inbox' + (live ? '?refresh=1' : ''));
      if (version !== generation) return;
      rows = data.threads;
      enabled = data.dms;
      dm.textContent = enabled ? 'Pause DM inbox' : 'Enable DM inbox';
      summary.textContent = data.issues.join(' · ') || 'Listening for replies to @' + currentAccount.username + (data.tracked ? ' · ' + data.tracked + ' pinned' : '');
      const newItems = rows.filter(thread => thread.unread && !notified.has(thread.targetId));
      for (const thread of newItems) notified.add(thread.targetId);
      if (newItems.length) {
        const latest = newItems[0];
        toastId = latest.id;
        toastOpen.textContent = name(latest) + (latest.kind === 'dm' ? ' sent you a DM'
          : latest.publishedPost ? ' replied to your post' : ' replied to your comment');
        if (newItems.length > 1) toastOpen.textContent += ' · +' + (newItems.length - 1);
        toast.hidden = false;
      }
      render();
    } catch (error) {
      if (version === generation) summary.textContent = error.message;
    } finally {
      if (pending === version) pending = null;
    }
  }

  async function openThread(id) {
    const next = rows.find(thread => thread.id === id);
    if (!next) return;
    if (active !== id) {
      field.value = '';
      replyTo = null;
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
  toastOpen.onclick = () => openThread(toastId);
  get('#toast-dismiss').onclick = () => { toast.hidden = true; };
  track.addEventListener('submit', async event => {
    event.preventDefault();
    const button = track.querySelector('button');
    button.disabled = true;
    try {
      await api('/api/inbox/track', { comment: get('#comment-link').value });
      track.reset();
      await refresh();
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
      await api(route(thread.id, 'reply'), { text: field.value, targetId: replyTo || thread.targetId });
      if (active === thread.id && version === generation) {
        field.value = '';
        replyTo = null;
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
    setAccount(account, onlyPublic) {
      if (account === currentAccount && onlyPublic === publicOnly) return;
      currentAccount = account;
      publicOnly = onlyPublic;
      dm.hidden = publicOnly;
      get('#inbox-description').textContent = publicOnly ? 'Public replies on X.' : 'Public replies and direct messages on X.';
      generation++;
      clearInterval(timer);
      rows = [];
      notified = new Set();
      active = null;
      replyTo = null;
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
