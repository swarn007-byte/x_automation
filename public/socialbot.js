import { element } from './agev0-sources.js';

export function createSocialBot(api) {
  const get = id => document.getElementById(id);
  const dialog = get('socialbot');
  const toggle = get('socialbot-toggle');
  const close = get('socialbot-close');
  const search = get('socialbot-search');
  const query = get('socialbot-query');
  const message = get('socialbot-message');
  const list = get('socialbot-results');
  const heading = get('socialbot-posts-title');
  const empty = get('socialbot-empty');
  const select = get('socialbot-select');
  const review = get('socialbot-review');
  const edit = get('socialbot-edit');
  const send = get('socialbot-send');
  const status = get('socialbot-status');
  const selected = new Set();
  const outcomes = new Map();
  let posts = [];
  let busy = false;
  let reviewing = false;

  const chosen = () => posts.filter(post => selected.has(post.id));
  const sendable = () => chosen().filter(post => post.replyTicket && !outcomes.has(post.id));
  const postLabel = post => post.username ? '@' + post.username : 'X post ' + post.id;

  function updateControls() {
    const ready = sendable().length;
    const all = selected.size === posts.length;
    query.disabled = search.querySelector('button').disabled = busy;
    close.disabled = busy;
    message.readOnly = reviewing || busy;
    select.hidden = reviewing || posts.length === 0;
    select.disabled = busy;
    select.textContent = all ? 'Clear selection' : 'Select all';
    review.hidden = reviewing;
    review.disabled = busy || selected.size === 0 || !message.value.trim();
    review.textContent = selected.size ? 'Review ' + selected.size + (selected.size === 1 ? ' reply' : ' replies') : 'Review replies';
    edit.hidden = !reviewing;
    edit.disabled = busy;
    send.hidden = !reviewing || !ready;
    send.disabled = busy;
    send.textContent = 'Send ' + ready + (ready === 1 ? ' reply on X' : ' replies on X');
  }

  function link(text, url) {
    const anchor = element('a', text, 'button socialbot-compact');
    anchor.href = url;
    anchor.target = '_blank';
    anchor.rel = 'noopener noreferrer';
    return anchor;
  }

  function copiedLink(post) {
    const anchor = link('Copy & open on X', post.url);
    anchor.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(message.value.trim());
        status.textContent = 'Reply copied. Paste it into the reply composer on X.';
      } catch {
        message.focus();
        message.select();
        status.textContent = 'Copy the selected message, then paste it into the reply composer on X.';
      }
    });
    return anchor;
  }

  function render() {
    search.hidden = reviewing;
    heading.textContent = reviewing ? 'Review reply queue' : 'Select posts';
    empty.hidden = posts.length > 0;
    get('socialbot-hint').textContent = reviewing
      ? 'Only posts with an X reply signal can be sent here. X makes the final decision.'
      : 'Choose posts from people who would welcome this reply.';

    list.replaceChildren(...(reviewing ? chosen() : posts).map(post => {
      const row = element('li', undefined, 'socialbot-post');
      if (!reviewing) {
        const label = element('label', undefined, 'socialbot-choice');
        const check = element('input');
        check.type = 'checkbox';
        check.checked = selected.has(post.id);
        check.disabled = busy;
        check.addEventListener('change', () => {
          if (check.checked) selected.add(post.id);
          else selected.delete(post.id);
          updateControls();
        });
        label.append(check, element('span', postLabel(post)));
        row.append(label);
      } else {
        row.append(element('strong', postLabel(post)));
      }
      row.append(element('p', post.text || 'Post with media', 'socialbot-post-text'));
      const result = outcomes.get(post.id);
      const label = result ? {
        sent: 'Sent on X',
        alreadySent: 'Already sent',
        rejected: result.message,
        unconfirmed: 'Send unconfirmed. Check the post on X.',
      }[result.status] : post.replyTicket ? 'Can try via X API' : 'Open on X to reply';
      row.append(element('span', label, 'socialbot-post-status'));
      if (reviewing && result?.url) {
        row.append(link('View reply on X', result.url));
      } else if (reviewing && result?.status === 'unconfirmed') {
        row.append(link('Check on X', post.url));
      } else if (reviewing && (!post.replyTicket || result?.status === 'rejected')) {
        row.append(copiedLink(post));
      }
      return row;
    }));
    updateControls();
  }

  const dismiss = () => { if (!busy) dialog.close(); };
  close.addEventListener('click', dismiss);
  dialog.addEventListener('cancel', event => { if (busy) event.preventDefault(); });
  toggle.addEventListener('click', () => {
    if (!query.value) query.value = get('query').value.trim();
    dialog.showModal();
  });

  search.addEventListener('submit', async event => {
    event.preventDefault();
    if (busy || !query.value.trim()) return;
    busy = true;
    status.textContent = 'Searching recent X posts…';
    render();
    try {
      const data = await api('/api/socialbot/posts?' + new URLSearchParams({ q: query.value.trim() }));
      posts = [...new Map(data.posts.map(post => [post.id, post])).values()];
      selected.clear();
      outcomes.clear();
      empty.textContent = 'No recent posts matched your search.';
      status.textContent = posts.length + (posts.length === 1 ? ' post found.' : ' posts found.');
    } catch (error) {
      status.textContent = error.message;
    } finally {
      busy = false;
      render();
    }
  });

  select.addEventListener('click', () => {
    if (selected.size === posts.length) selected.clear();
    else posts.forEach(post => selected.add(post.id));
    render();
    select.focus();
  });
  message.addEventListener('input', updateControls);
  review.addEventListener('click', () => {
    reviewing = true;
    render();
    const ready = sendable().length;
    status.textContent = selected.size + ' selected · ' + ready + ' can try via X API';
    (ready ? send : edit).focus();
  });
  edit.addEventListener('click', () => {
    reviewing = false;
    status.textContent = '';
    render();
    message.focus();
  });
  send.addEventListener('click', async () => {
    const pending = sendable();
    if (busy || !reviewing || !pending.length) return;
    busy = true;
    updateControls();
    const text = message.value.trim();
    let sent = 0;
    let alreadySent = 0;
    let rejected = 0;
    let unconfirmed = 0;
    let pause = '';
    for (const [index, post] of pending.entries()) {
      status.textContent = 'Sending ' + (index + 1) + ' of ' + pending.length + '…';
      try {
        const result = await api('/api/socialbot/reply', { targetId: post.id, replyTicket: post.replyTicket, text });
        outcomes.set(post.id, result);
        if (result.status === 'sent') sent++;
        else if (result.status === 'alreadySent') alreadySent++;
        else {
          unconfirmed++;
          pause = 'Check the unconfirmed reply on X before trying again.';
          break;
        }
      } catch (error) {
        if (!error.status || error.status >= 500) {
          outcomes.set(post.id, { status: 'unconfirmed' });
          unconfirmed++;
          pause = 'Check the unconfirmed reply on X before trying again.';
          break;
        }
        if ([400, 401, 402, 429].includes(error.status)) {
          pause = error.message;
          break;
        }
        outcomes.set(post.id, { status: 'rejected', message: error.message });
        rejected++;
      }
    }
    busy = false;
    render();
    const summary = [sent + ' sent'];
    if (alreadySent) summary.push(alreadySent + ' already sent');
    if (rejected) summary.push(rejected + ' rejected');
    if (unconfirmed) summary.push(unconfirmed + ' unconfirmed');
    if (sendable().length) summary.push(sendable().length + ' pending');
    status.textContent = summary.join(' · ') + '. ' + pause;
    (sendable().length ? send : edit).focus();
  });

  return {
    setAccount(account) {
      toggle.hidden = !account;
      get('socialbot-identity').textContent = account ? 'Reply from @' + account.username : '';
      if (!account) {
        dialog.close();
        posts = [];
        selected.clear();
        outcomes.clear();
        reviewing = false;
        status.textContent = '';
        message.value = query.value = '';
        empty.textContent = 'Search recent posts to start a reply queue.';
        render();
      }
    },
  };
}
