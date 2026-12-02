import { Router } from 'express';
import { randomUUID } from 'node:crypto';
import { draftReply } from './agev0.js';

const isId = value => typeof value === 'string' && /^\d{1,20}$/.test(value);
const statusUrl = id => `https://x.com/i/status/${id}`;
const parentId = post => post.referenced_tweets?.find(ref => ref.type === 'replied_to')?.id;
const requestBody = body => ({
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
});

function statusId(value) {
  if (isId(value)) return value;
  if (typeof value !== 'string') return;
  try {
    const url = new URL(value.trim());
    if (url.protocol !== 'https:' || !['x.com', 'www.x.com', 'twitter.com', 'www.twitter.com'].includes(url.hostname)) return;
    return url.pathname.match(/\/status\/(\d{1,20})\/?$/)?.[1];
  } catch {
    return;
  }
}

export function createInbox(request, index) {
  const router = Router();
  const sessions = new Map();
  const expire = setInterval(() => {
    for (const [id, data] of sessions) if (Date.now() - data.touched > 2 * 60 * 60 * 1000) sessions.delete(id);
  }, 60_000);
  expire.unref();

  function state(req) {
    if (!sessions.has(req.sessionID)) sessions.set(req.sessionID, {
      tracked: new Map(), published: new Map(), threads: new Map(), seen: new Set(), drafts: new Map(),
      inboxChanges: new Map(), dms: false, lastSync: 0
    });
    const value = sessions.get(req.sessionID);
    value.touched = Date.now();
    return value;
  }

  function queuePublicThread(data, thread) {
    if (index && thread.kind === 'public') data.inboxChanges.set(thread.id, { thread });
  }

  async function saveInbox(req, data) {
    if (!index || !data.inboxChanges.size) return;
    const changes = [...data.inboxChanges];
    try {
      await index.savePublicInbox('x:' + req.session.account.id, changes.map(([, { thread }]) => thread));
      for (const [id, change] of changes) if (data.inboxChanges.get(id) === change) data.inboxChanges.delete(id);
      data.storageError = false;
    } catch {
      data.storageError = true;
    }
  }

  router.use(async (req, res, next) => {
    const data = state(req);
    if (index) {
      data.restored ||= index.loadPublicInbox('x:' + req.session.account.id).then(threads => {
        for (const thread of threads) {
          if (!data.threads.has(thread.id)) {
            data.threads.set(thread.id, thread);
            if (thread.tracked && index) data.tracked.set(thread.tracked.id, thread.tracked);
          }
        }
        data.storageError = false;
      }).catch(() => {
        data.restored = undefined;
        data.storageError = true;
      });
      await data.restored;
    }
    next();
  });

  function add(data, { id, kind, authorId, handle, seed, messageId, publishedPost, ...message }) {
    if (!isId(messageId) || data.seen.has(messageId) ||
        data.threads.get(id)?.messages.some(entry => entry.id === messageId)) return;
    data.seen.add(messageId);
    if (data.seen.size > 2000) data.seen.delete(data.seen.values().next().value);
    if (!data.threads.has(id)) {
      if (data.threads.size >= 75) data.threads.delete(data.threads.keys().next().value);
      data.threads.set(id, { id, kind, authorId, handle, messages: seed ? [seed] : [], unread: 0 });
    }
    const thread = data.threads.get(id);
    if (handle && !publishedPost) thread.handle = handle;
    if (publishedPost) thread.publishedPost = publishedPost;
    thread.messages.push({ ...message, id: messageId, authorId, handle, url: kind === 'public' ? statusUrl(messageId) : undefined });
    thread.messages.sort((a, b) => a.date.localeCompare(b.date));
    if (!thread.publishedPost) thread.messages = thread.messages.slice(-40);
    if (!message.outgoing) thread.unread++;
    if (!message.outgoing && (!thread.targetDate || message.date >= thread.targetDate)) {
      thread.targetId = messageId;
      thread.targetDate = message.date;
    }
    if (!thread.updated || message.date > thread.updated) thread.updated = message.date;
    queuePublicThread(data, thread);
  }

  function rememberPublished(data, posts) {
    for (const post of posts) data.published.set(post.id, post);
    if (data.published.size <= 10) return;
    const sorted = [...data.published.keys()].sort((a,b) => a.length - b.length || a.localeCompare(b));
    for (const id of sorted.slice(0, -10)) data.published.delete(id);
  }

  function savedRoot(data, id) {
    return data.threads.get('public-' + id)?.publishedPost || data.published.get(id);
  }

  function ownRoot(post, id, author) {
    if (post?.id !== id || post.author_id !== author || parentId(post) ||
        (post.conversation_id && post.conversation_id !== id)) return;
    return { id, text: post.text || '', url: statusUrl(id),
      date: post.created_at || new Date().toISOString(), outgoing: true };
  }

  function addOwnReply(data, account, root, reply) {
    add(data, {
      id: 'public-' + root.id, kind: 'public', authorId: account.id, handle: account.username,
      seed: root, publishedPost: root, messageId: reply.id, outgoing: true,
      parentId: reply.parentId || root.id, text: reply.text, date: reply.date
    });
  }

  async function syncProfile(req, data) {
    const { provider, account: { id: author } } = req.session;
    if (!['treg', 'direct'].includes(provider)) return;
    const scope = 'x:' + author;
    const connectedAt = req.session.connectedAt || new Date(Math.floor(Date.now() / 1000) * 1000).toISOString();
    const { since, start } = index ? await index.profileCheckpoint(scope, connectedAt) :
      (data.profileCheckpoint ||= { start: connectedAt });
    if (index && !data.profileRestored) {
      rememberPublished(data, await index.recentProfilePosts(scope));
      data.profileRestored = true;
    }
    if (!since && Date.now() - Date.parse(start) < 10_000) {
      data.sourceSync = { status: 'watching', persistent: Boolean(index) };
      return;
    }
    const sweep = data.profileSweep?.since === since ? data.profileSweep : undefined;
    const query = new URLSearchParams({
      max_results: '50', exclude: 'retweets',
      'tweet.fields': 'author_id,conversation_id,created_at,in_reply_to_user_id,referenced_tweets',
      expansions: 'referenced_tweets.id'
    });
    if (since) query.set('since_id', since);
    else query.set('start_time', start.replace(/\.\d{3}Z$/, 'Z'));
    if (sweep?.page) query.set('pagination_token', sweep.page);
    const result = await request(req, `/users/${encodeURIComponent(author)}/tweets?${query}`);
    if (!Array.isArray(result?.data) && result?.meta?.result_count !== 0) throw Error('Invalid profile response');
    const posts = [];
    let newest = sweep?.newest || since;
    for (const post of result.data || []) {
      if (post.author_id !== author || !isId(post.id)) continue;
      if (post.referenced_tweets?.some(ref => ref.type === 'retweeted')) continue;
      if (since ? BigInt(post.id) <= BigInt(since) : !(Date.parse(post.created_at) >= Date.parse(start))) continue;
      if (!newest || BigInt(post.id) > BigInt(newest)) newest = post.id;
      const postScope = post.conversation_id !== post.id && isId(post.conversation_id) ? post.conversation_id : undefined;
      if (!postScope && parentId(post)) continue;
      if (typeof post.text !== 'string' || !post.text.trim()) continue;
      posts.push({ id: post.id, text: post.text, url: statusUrl(post.id), postScope,
        parentId: parentId(post), toAuthor: post.in_reply_to_user_id,
        date: post.created_at || new Date().toISOString(), outgoing: true });
    }
    rememberPublished(data, posts.filter(post => !post.postScope));
    const timeline = data.agev0Timeline ||= new Map();
    for (const post of posts) timeline.set(post.id, post);
    for (const id of [...timeline.keys()].sort((a,b) => a.length - b.length || a.localeCompare(b)).slice(0, -50)) timeline.delete(id);
    const referenced = new Map((result.includes?.tweets || []).map(post => [post.id, post]));
    const replyRoots = new Map();
    const missingRoots = new Set();
    for (const reply of posts) {
      const id = reply.postScope;
      if (!id || replyRoots.has(id)) continue;
      const known = savedRoot(data, id) || ownRoot(referenced.get(id), id, author);
      if (known) replyRoots.set(id, known);
      else if (!referenced.has(id) && reply.toAuthor === author) missingRoots.add(id);
    }
    await Promise.allSettled([...missingRoots].slice(0, 5).map(async id => {
      const { data: root } = await request(req, `/tweets/${id}?tweet.fields=author_id,conversation_id,created_at,referenced_tweets`);
      const known = ownRoot(root, id, author);
      if (known) replyRoots.set(id, known);
    }));
    for (const reply of posts) {
      const root = replyRoots.get(reply.postScope);
      if (root) addOwnReply(data, req.session.account, root, reply);
    }
    if (index && posts.length) await index.indexPosts(scope, posts);
    // Finish the current window before advancing the cursor.
    const page = result.meta?.next_token;
    if (page) data.profileSweep = { since, page, newest };
    else {
      if (newest && newest !== since) {
        if (index) await index.advanceProfileCursor(scope, newest);
        else data.profileCheckpoint.since = newest;
      }
      data.profileSweep = undefined;
    }
    data.sourceSync = { status: page ? 'scanning' : 'ready', persistent: Boolean(index), checkedAt: new Date().toISOString() };
  }

  async function publicReplies(req, data) {
    const trackedSnapshot = new Map(data.tracked);
    const published = new Map(data.published);
    const conversationPosts = new Map();
    for (const thread of data.threads.values()) {
      if (!thread.publishedPost) continue;
      published.set(thread.publishedPost.id, thread.publishedPost);
      for (const message of thread.messages) conversationPosts.set(message.id, thread.publishedPost);
    }
    const ids = [...new Set([...trackedSnapshot.values()].map(entry => entry.conversationId).concat([...published.keys()]))];
    const automaticScope = 'to:' + req.session.account.username;
    const scopes = [automaticScope];
    for (let offset = 0; offset < ids.length; offset += 10) {
      scopes.push(ids.slice(offset, offset + 10).map(id => 'conversation_id:' + id).join(' OR '));
    }
    const cursors = data.publicSearches ||= new Map();
    for (const key of cursors.keys()) if (!scopes.includes(key)) cursors.delete(key);
    const results = await Promise.allSettled(scopes.map(async scope => {
      const cursor = cursors.get(scope) || {};
      const query = new URLSearchParams({
        query: `(${scope}) is:reply`, max_results: '100',
        expansions: 'author_id,referenced_tweets.id',
        'tweet.fields': 'author_id,conversation_id,created_at,in_reply_to_user_id,referenced_tweets'
      });
      if (cursor.since) query.set('since_id', cursor.since);
      if (cursor.page) query.set('next_token', cursor.page);
      const result = await request(req, '/tweets/search/recent?' + query);
      cursor.newest ||= result.meta?.newest_id;
      cursor.page = result.meta?.next_token;
      if (!cursor.page) {
        cursor.since = cursor.newest || cursor.since;
        cursor.newest = undefined;
      }
      cursors.set(scope, cursor);
      return { result, automatic: scope === automaticScope };
    }));
    data.replyChecks = results.map((outcome, i) => {
      const postIds = i === 0 ? [] : ids.slice((i - 1) * 10, i * 10);
      const label = i === 0 ? 'Replies to your handle' :
        'Thread search · ' + postIds.length + (postIds.length === 1 ? ' post' : ' posts');
      if (outcome.status === 'fulfilled') return { label, postIds, ok: true, count: outcome.value.result.data?.length || 0 };
      const { reason } = outcome;
      return { label, postIds, ok: false, status: reason?.upstreamStatus || reason?.status, billing: reason?.billing };
    });
    const parents = new Map();
    const users = new Map();
    for (const result of results) {
      if (result.status !== 'fulfilled') continue;
      for (const post of result.value.result.includes?.tweets || []) parents.set(post.id, post);
      for (const user of result.value.result.includes?.users || []) users.set(user.id, user.username);
    }
    for (const post of parents.values()) {
      if (post.author_id !== req.session.account.id || !isId(post.id) ||
          (post.conversation_id && post.conversation_id !== post.id) || parentId(post)) continue;
      if (!published.has(post.id)) published.set(post.id, {
        id: post.id, text: post.text || '', outgoing: true, url: statusUrl(post.id),
        date: post.created_at || new Date().toISOString()
      });
    }
    const unresolved = new Set();
    const author = req.session.account.id;
    for (const { status, value } of results) {
      if (status !== 'fulfilled' || !value.automatic) continue;
      for (const reply of value.result.data || []) {
        const parent = parentId(reply);
        const root = reply.conversation_id || parents.get(parent)?.conversation_id;
        if (!isId(root) || reply.author_id === author || published.has(root) || parents.get(root)?.author_id) continue;
        if (reply.in_reply_to_user_id === author || parents.get(parent)?.author_id === author) unresolved.add(root);
      }
    }
    await Promise.allSettled([...unresolved].slice(0, 8).map(async id => {
      const { data: root } = await request(req, `/tweets/${id}?tweet.fields=author_id,conversation_id,created_at,referenced_tweets`);
      if (root?.id === id) parents.set(id, root);
      const owned = ownRoot(root, id, author);
      if (owned) published.set(id, owned);
    }));
    for (const { status, value } of results) {
      if (status !== 'fulfilled') continue;
      const { result, automatic } = value;
      for (const post of [...(result.data || [])].reverse()) {
        const parent = parentId(post);
        if (!isId(post.author_id)) continue;
        const tracked = trackedSnapshot.get(parent);
        const original = parents.get(parent);
        const root = post.conversation_id || original?.conversation_id;
        const ownRootByReply = isId(root) && root === parent && !original?.author_id && post.in_reply_to_user_id === author;
        const publishedPost = published.get(root) || published.get(parent) || conversationPosts.get(parent) ||
          (ownRootByReply ? { id: root, text: '', outgoing: true, url: statusUrl(root),
            date: post.created_at || new Date().toISOString() } : undefined);
        if (!isId(parent) && !publishedPost) continue;
        const outgoing = post.author_id === req.session.account.id;
        const ownComment = original?.author_id === req.session.account.id ||
          (!original?.author_id && post.in_reply_to_user_id === req.session.account.id);
        if (!publishedPost && (outgoing || (tracked ? tracked.authorId !== post.author_id : !automatic || !ownComment))) continue;
        const threadId = publishedPost ? 'public-' + publishedPost.id :
          tracked?.threadId || 'public-' + (isId(root) ? root : parent) + '-' + post.author_id;
        const seed = publishedPost || tracked?.seed || (original ? {
          id: parent, text: original.text || '', date: original.created_at || post.created_at || new Date().toISOString(),
          outgoing: true, url: statusUrl(parent)
        } : undefined);
        add(data, {
          id: threadId, kind: 'public', authorId: post.author_id,
          handle: users.get(post.author_id) || tracked?.handle, seed, publishedPost,
          outgoing, parentId: parent, text: post.text || '',
          date: post.created_at || new Date().toISOString(), messageId: post.id
        });
        if (publishedPost) {
          published.set(publishedPost.id, publishedPost);
          conversationPosts.set(post.id, publishedPost);
        }
      }
    }
    if (results.every(result => result.status === 'rejected')) throw results[0].reason;
  }

  async function directMessages(req, data) {
    if (!data.dms) return;
    const query = new URLSearchParams({
      event_types: 'MessageCreate', max_results: '20', expansions: 'sender_id',
      'dm_event.fields': 'id,text,sender_id,dm_conversation_id,created_at'
    });
    const result = await request(req, '/dm_events?' + query);
    if (!data.dms) return;
    const users = new Map((result.includes?.users || []).map(user => [user.id, user.username]));
    for (const event of [...(result.data || [])].reverse()) {
      const ids = event.dm_conversation_id?.split('-') || [];
      if (ids.length !== 2 || !ids.includes(req.session.account.id) || !ids.includes(event.sender_id) ||
          event.sender_id === req.session.account.id || !isId(event.id)) continue;
      data.dmSeen.add(event.id);
      add(data, {
        id: 'dm-' + event.dm_conversation_id, kind: 'dm', authorId: event.sender_id,
        handle: users.get(event.sender_id), text: event.text || '[Attachment]', messageId: event.id,
        date: event.created_at || new Date().toISOString()
      });
    }
  }

  router.get('/', async (req, res) => {
    const data = state(req);
    const interval = req.query.manual === '1' ? 10_000 : 55_000;
    if (req.query.refresh === '1' && !data.sync && Date.now() - data.lastSync >= interval) {
      data.lastSync = Date.now();
      const profile = syncProfile(req, data).catch(error => {
        data.sourceSync = { status: 'failed', ...(error.upstreamStatus && { code: error.upstreamStatus }) };
      });
      data.sync = Promise.allSettled([publicReplies(req, data), directMessages(req, data), profile]).then(results => {
        const status = result => result.status === 'rejected' ? result.reason.upstreamStatus || result.reason.status || 502 : undefined;
        data.publicError = status(results[0]);
        data.dmError = status(results[1]);
        data.issues = results.slice(0, 2).flatMap((result, i) => result.status === 'fulfilled' ? [] :
          [`${i ? 'DM inbox' : 'Public replies'}: ${result.reason.status < 500 ? result.reason.message : 'Provider request failed.'}`]);
      }).finally(() => { data.sync = null; });
    }
    if (data.sync) await data.sync;
    const threads = [...data.threads.values()];
    await saveInbox(req, data);
    const visiblePosts = new Set(threads.map(thread => thread.publishedPost?.id));
    const waiting = [...data.published.values()].filter(post => !visiblePosts.has(post.id));
    res.json({ threads: threads.sort((a, b) => b.updated.localeCompare(a.updated)), waiting,
      tracked: data.tracked.size, dms: data.dms, issues: data.issues || [], sourceSync: data.sourceSync,
      publicError: data.publicError, dmError: data.dmError, replyChecks: data.replyChecks || [],
      storage: data.storageError ? 'unavailable' : index ? 'persistent' : 'session' });
  });

  router.post('/track', async (req, res) => {
    const id = statusId(req.body?.comment);
    if (!id) return res.status(400).json({ error: 'Paste a valid X post or reply link.' });
    const data = state(req);
    const rootThreadId = 'public-' + id;
    const existing = data.threads.get(rootThreadId);
    if (existing?.publishedPost?.text) return res.json({ threadId: existing.id, tracked: data.tracked.size });
    if (data.tracked.has(id)) return res.json({ threadId: data.tracked.get(id).threadId, tracked: data.tracked.size });
    const fields = 'tweet.fields=author_id,referenced_tweets,created_at,conversation_id';
    let comment = data.published.get(id);
    if (comment) comment = { ...comment, author_id: req.session.account.id, created_at: comment.date };
    else {
      try {
        const result = await request(req, `/tweets/${id}?${fields}`);
        comment = result?.data;
      } catch (error) {
        if (error.billing) return res.status(402).json({
          error: 'Treg rejected this exact post lookup (HTTP 402). ' + error.billing.reason
        });
        throw error;
      }
    }
    if (comment?.id !== id || comment.author_id !== req.session.account.id) {
      return res.status(400).json({ error: 'Use a post or reply published by the connected X account.' });
    }
    const parentPostId = parentId(comment);
    if (!parentPostId && (!comment.conversation_id || comment.conversation_id === id)) {
      const post = {
        id, text: comment.text || '', date: comment.created_at || new Date().toISOString(),
        outgoing: true, url: statusUrl(id)
      };
      const thread = existing?.publishedPost
        ? { ...existing, publishedPost: post, messages: existing.messages.map(message => message.id === id ? post : message) }
        : { id: rootThreadId, kind: 'public', publishedPost: post, messages: [post], unread: 0, updated: post.date };
      data.threads.set(rootThreadId, thread);
      queuePublicThread(data, thread);
      for (const reply of data.agev0Timeline?.values() || []) {
        if (reply.postScope === id) addOwnReply(data, req.session.account, post, reply);
      }
      await saveInbox(req, data);
      data.lastSync = 0;
      return res.status(201).json({ threadId: rootThreadId, tracked: data.tracked.size });
    }
    if (!isId(parentPostId)) return res.status(400).json({ error: 'The provider did not identify the parent post for that reply.' });
    if (data.tracked.size >= 30) return res.status(400).json({ error: 'This local session can track up to 30 comments.' });
    const { data: parent, includes } = await request(req, `/tweets/${parentPostId}?tweet.fields=author_id,conversation_id&expansions=author_id`);
    if (!parent?.author_id) {
      return res.status(400).json({ error: 'X did not return the parent post’s author.' });
    }
    if (parent.author_id === req.session.account.id) {
      const rootId = comment.conversation_id || parent.conversation_id || parent.id;
      if (isId(rootId)) {
        let root = savedRoot(data, rootId) || ownRoot(parent, rootId, req.session.account.id);
        if (!root && parent.id !== rootId) {
          const result = await request(req, `/tweets/${rootId}?${fields}`);
          root = ownRoot(result?.data, rootId, req.session.account.id);
        }
        if (root) {
          addOwnReply(data, req.session.account, root, {
            id, parentId: parentPostId, text: comment.text || '', date: comment.created_at || new Date().toISOString()
          });
          await saveInbox(req, data);
          data.lastSync = 0;
          return res.status(201).json({ threadId: 'public-' + root.id, tracked: data.tracked.size });
        }
      }
      return res.status(400).json({ error: 'Choose a comment you left on another account’s post.' });
    }
    const conversationId = comment.conversation_id || parent.conversation_id || parent.id;
    if (!isId(conversationId)) return res.status(502).json({ error: 'X did not return the conversation ID for this comment.' });
    const handle = includes?.users?.find(user => user.id === parent.author_id)?.username;
    const seed = {
      id, text: comment.text || '', date: comment.created_at || new Date().toISOString(),
      outgoing: true, url: statusUrl(id)
    };
    const threadId = 'post-' + id;
    const tracked = { id, authorId: parent.author_id, handle, threadId, conversationId, seed };
    data.tracked.set(id, tracked);
    const thread = {
      id: threadId, kind: 'public', authorId: parent.author_id, handle,
      messages: [seed], unread: 0, updated: seed.date, tracked
    };
    data.threads.set(threadId, thread);
    queuePublicThread(data, thread);
    await saveInbox(req, data);
    data.lastSync = 0;
    data.publicSearches = new Map();
    res.status(201).json({ threadId, tracked: data.tracked.size });
  });

  router.post('/dm-access', (req, res) => {
    const data = state(req);
    if (req.session.provider === 'twitterapi') {
      return res.status(403).json({ error: 'Use Official X API or Treg for DMs.' });
    }
    data.dms = req.body?.enabled === true;
    if (data.dms) {
      for (const messageId of data.dmSeen || []) data.seen.delete(messageId);
      data.dmSeen = new Set();
    }
    data.lastSync = 0;
    if (!data.dms) {
      for (const [id, thread] of data.threads) if (thread.kind === 'dm') data.threads.delete(id);
      data.dmError = undefined;
      data.issues = (data.issues || []).filter(issue => !issue.startsWith('DM inbox:'));
    }
    res.json({ enabled: data.dms });
  });

  router.use('/threads/:id', (req, res, next) => {
    req.inboxState = state(req);
    req.thread = req.inboxState.threads.get(req.params.id);
    if (!req.thread || (req.thread.kind === 'dm' && !req.inboxState.dms)) {
      return res.status(404).json({ error: 'Conversation is unavailable in this session.' });
    }
    next();
  });

  router.post('/threads/:id/read', async (req, res) => {
    const { thread, inboxState } = req;
    if (thread.targetId && req.body?.targetId === thread.targetId) {
      thread.unread = 0;
      thread.readThrough = { id: thread.targetId, date: thread.targetDate };
      queuePublicThread(inboxState, thread);
      await saveInbox(req, inboxState);
    }
    res.sendStatus(204);
  });

  router.post('/threads/:id/follow', async (req, res) => {
    const thread = req.thread;
    if (thread.publishedPost) return res.status(400).json({ error: 'Open the commenter’s profile on X to follow them.' });
    const result = await request(req, `/users/${req.session.account.id}/following`, requestBody({
      target_user_id: thread.authorId
    }));
    thread.follow = result.data?.following ? 'Following' : result.data?.pending_follow ? 'Requested' : null;
    queuePublicThread(req.inboxState, thread);
    await saveInbox(req, req.inboxState);
    res.json({ follow: thread.follow });
  });

  router.post('/threads/:id/draft', async (req, res) => {
    const thread = req.thread;
    const target = thread.messages.find(message => message.id === req.body?.targetId && !message.outgoing);
    if (!thread.publishedPost || !target) {
      return res.status(400).json({ error: 'Choose a public comment on one of your posts.' });
    }
    const data = req.inboxState;
    if (data.drafting) return res.status(409).json({ error: 'Agev0 is preparing another draft.' });
    data.drafting = true;
    try {
      const parent = thread.messages.find(message => message.id === target.parentId);
      let post = thread.publishedPost;
      let postContext = post.text?.trim() ? 'Original post loaded from Inbox' : 'Original post text unavailable';
      let postLookupFailed = false;
      if (!post.text?.trim()) {
        const saved = data.published.get(post.id);
        if (saved?.text?.trim()) {
          post = saved;
          postContext = 'Original post loaded from the session';
        } else {
          try {
            const { data: original } = await request(req,
              `/tweets/${post.id}?tweet.fields=author_id,conversation_id,created_at,referenced_tweets`);
            post = ownRoot(original, post.id, req.session.account.id) || post;
            if (post.text?.trim()) postContext = 'Original post loaded from X';
          } catch {
            postLookupFailed = true;
          }
        }
        if (post.text?.trim()) {
          thread.publishedPost = post;
          thread.messages = thread.messages.map(message => message.id === post.id ? post : message);
          queuePublicThread(data, thread);
          await saveInbox(req, data);
        }
      }
      const profile = [...(data.agev0Timeline?.values() || []), ...data.published.values()]
        .filter(source => !source.postScope || source.postScope === post.id);
      const input = { comment: target, parent, post, profile };
      let indexed = [];
      let unavailable = false;
      if (index) {
        const account = 'x:' + req.session.account.id;
        try {
          indexed = await index.retrieve(account, input, { keywordOnly: !process.env.AGEV0_XAI_API_KEY?.trim() });
        } catch {
          unavailable = true;
        }
      }
      const result = await draftReply({ ...input, indexed });
      result.postContext = postContext;
      const notices = [
        result.notice,
        postLookupFailed && 'The X provider could not load the original post for this draft.',
        unavailable && 'The source index was partly unavailable. Review the excerpts before using this result.'
      ].filter(Boolean);
      if (notices.length) result.notice = notices.join(' ');
      if (result.status === 'draft') {
        const id = randomUUID();
        if (data.drafts.size >= 30) data.drafts.delete(data.drafts.keys().next().value);
        data.drafts.set(id, { threadId: thread.id, targetId: target.id, sources: result.sources, text: result.text });
        result.id = id;
      }
      res.json(result);
    } finally {
      data.drafting = false;
    }
  });

  router.post('/threads/:id/reply', async (req, res) => {
    const thread = req.thread;
    const data = req.inboxState;
    const text = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
    const length = thread.kind === 'public' ? 280 : 10000;
    if (!text || [...text].length > length) return res.status(400).json({ error: `Enter 1 to ${length} characters.` });
    const targetId = req.body?.targetId;
    const validTarget = thread.kind === 'public'
      ? isId(targetId) && thread.messages.some(message => message.id === targetId && !message.outgoing)
      : targetId && targetId === thread.targetId;
    if (!validTarget) return res.status(409).json({ error: 'That message is no longer available. Refresh the conversation and select it again.' });
    const draftId = req.body?.draftId;
    const draft = data.drafts.get(draftId);
    if (draftId && (!draft || draft.threadId !== thread.id || draft.targetId !== targetId || draft.sending)) {
      return res.status(409).json({ error: 'This Agev0 draft is unavailable. Generate a new draft or send a manual reply.' });
    }
    if (draft) draft.sending = true;
    try {
      const result = thread.kind === 'public'
        ? await request(req, '/tweets', requestBody({ text, reply: { in_reply_to_tweet_id: targetId } }))
        : await request(req, `/dm_conversations/${encodeURIComponent(thread.id.slice(3))}/messages`, requestBody({ text }));
      const id = thread.kind === 'public' ? result.data?.id : result.data?.dm_event_id;
      if (!isId(id)) throw new Error('Unexpected X response after sending.');
      const date = new Date().toISOString();
      const message = thread.messages.find(message => message.id === id);
      const agev0 = draft && { sources: draft.sources, edited: draft.text !== text };
      if (message && agev0) message.agev0 = agev0;
      if (!message) thread.messages.push({
        id, text, date, outgoing: true, parentId: targetId,
        url: thread.kind === 'public' ? statusUrl(id) : undefined, agev0
      });
      if (draft) data.drafts.delete(draftId);
      thread.updated = date;
      if (thread.kind === 'public') {
        // Keep tracking a conversation after responding to it.
        const tracked = [...data.tracked.values()].find(entry => entry.threadId === thread.id);
        if (tracked && data.tracked.get(tracked.id) === tracked) {
          data.tracked.delete(tracked.id);
          thread.tracked = { ...tracked, id };
          data.tracked.set(id, thread.tracked);
        }
      }
      queuePublicThread(data, thread);
      await saveInbox(req, data);
      res.status(201).json({ thread });
    } finally {
      if (draft) draft.sending = false;
    }
  });

  return {
    router,
    async registerPost(req, post) {
      const data = state(req);
      const now = new Date().toISOString();
      const publishedPost = { ...post, outgoing: true, date: now };
      rememberPublished(data, [publishedPost]);
      if (index) {
        const id = 'public-' + post.id;
        const thread = data.threads.get(id) || { id, kind: 'public', messages: [publishedPost], publishedPost, unread: 0, updated: now };
        data.threads.set(id, thread);
        queuePublicThread(data, thread);
        await saveInbox(req, data);
      }
      data.lastSync = 0;
    },
    clear: id => sessions.delete(id)
  };
}
