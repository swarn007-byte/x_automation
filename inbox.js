import { Router } from 'express';
import { randomUUID } from 'node:crypto';
import { draftReply } from './agev0.js';

const isId = value => typeof value === 'string' && /^\d{1,20}$/.test(value);
const statusUrl = id => `https://x.com/i/status/${id}`;
const parentId = post => post.referenced_tweets?.find(ref => ref.type === 'replied_to')?.id;
const requestBody = body => ({
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
});

function commentId(value) {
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
      dms: false, lastSync: 0
    });
    const value = sessions.get(req.sessionID);
    value.touched = Date.now();
    return value;
  }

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
  }

  function rememberPublished(data, posts) {
    for (const post of posts) data.published.set(post.id, post);
    if (data.published.size <= 10) return;
    const sorted = [...data.published.keys()].sort((a,b) => a.length - b.length || a.localeCompare(b));
    for (const id of sorted.slice(0, -10)) data.published.delete(id);
  }

  async function syncProfile(req, data) {
    const { provider, account: { id: author } } = req.session;
    if (!['treg', 'direct'].includes(provider)) return;
    const scope = 'x:' + author;
    const since = index ? await index.profileCursor(scope, provider) : data.profileSince;
    const sweep = data.profileSweep?.since === since ? data.profileSweep : undefined;
    const query = new URLSearchParams({
      max_results: '50', exclude: 'retweets',
      'tweet.fields': 'author_id,conversation_id,created_at,referenced_tweets'
    });
    if (since) query.set('since_id', since);
    if (sweep?.page) query.set('pagination_token', sweep.page);
    const result = await request(req, `/users/${encodeURIComponent(author)}/tweets?${query}`);
    if (!Array.isArray(result?.data) && result?.meta?.result_count !== 0) throw Error('Invalid profile response');
    const posts = [];
    let newest = sweep?.newest || since;
    for (const post of result.data || []) {
      if (post.author_id !== author || !isId(post.id)) continue;
      if (post.referenced_tweets?.some(ref => ref.type === 'retweeted')) continue;
      if (!newest || BigInt(post.id) > BigInt(newest)) newest = post.id;
      const postScope = post.conversation_id !== post.id && isId(post.conversation_id) ? post.conversation_id : undefined;
      if (!postScope && parentId(post)) continue;
      if (typeof post.text !== 'string' || !post.text.trim()) continue;
      posts.push({ id: post.id, text: post.text, url: statusUrl(post.id), postScope,
        date: post.created_at || new Date().toISOString(), outgoing: true });
    }
    rememberPublished(data, posts.filter(post => !post.postScope));
    const timeline = data.agev0Timeline ||= new Map();
    for (const post of posts) timeline.set(post.id, post);
    for (const id of [...timeline.keys()].sort((a,b) => a.length - b.length || a.localeCompare(b)).slice(0, -50)) timeline.delete(id);
    if (index) {
      await index.indexPosts(scope, posts);
      rememberPublished(data, await index.recentProfilePosts(scope));
    }
    // The first scan imports one recent page. Later scans drain all pages before advancing since_id.
    const page = since && result.meta?.next_token;
    if (page) data.profileSweep = { since, page, newest };
    else {
      if (newest && newest !== since) {
        if (index) await index.advanceProfileCursor(scope, provider, newest);
        else data.profileSince = newest;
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
    for (const { status, value } of results) {
      if (status !== 'fulfilled') continue;
      const { result, automatic } = value;
      for (const post of [...(result.data || [])].reverse()) {
        const parent = parentId(post);
        if (!isId(parent) || !isId(post.author_id)) continue;
        const tracked = trackedSnapshot.get(parent);
        const original = parents.get(parent);
        const root = post.conversation_id || original?.conversation_id;
        const publishedPost = published.get(root) || published.get(parent) || conversationPosts.get(parent);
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
        if (publishedPost) conversationPosts.set(post.id, publishedPost);
      }
    }
    const failure = results.find(result => result.status === 'rejected');
    if (failure) throw failure.reason;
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
    if (req.query.refresh === '1' && !data.sync && Date.now() - data.lastSync >= 55_000) {
      data.lastSync = Date.now();
      const profile = syncProfile(req, data).catch(error => {
        data.sourceSync = { status: 'failed', ...(error.upstreamStatus && { code: error.upstreamStatus }) };
      });
      data.sync = Promise.allSettled([profile.then(() => publicReplies(req, data)), directMessages(req, data)]).then(results => {
        data.issues = results.flatMap((result, i) => result.status === 'fulfilled' ? [] :
          [`${i ? 'DM inbox' : 'Public replies'}: ${result.reason.status < 500 ? result.reason.message : 'Provider request failed.'}`]);
      }).finally(() => { data.sync = null; });
    }
    if (data.sync) await data.sync;
    const threads = [...data.threads.values()];
    const postsWithReplies = new Set(threads.map(thread => thread.publishedPost?.id));
    const waiting = [...data.published.values()].filter(post => !postsWithReplies.has(post.id));
    res.json({ threads: threads.sort((a, b) => b.updated.localeCompare(a.updated)), waiting,
      tracked: data.tracked.size, dms: data.dms, issues: data.issues || [], sourceSync: data.sourceSync });
  });

  router.post('/track', async (req, res) => {
    const id = commentId(req.body?.comment);
    if (!id) return res.status(400).json({ error: 'Paste a valid X comment link or post ID.' });
    const data = state(req);
    if (data.tracked.has(id)) return res.status(200).json({ tracked: data.tracked.size });
    if (data.tracked.size >= 30) return res.status(400).json({ error: 'This local session can track up to 30 comments.' });
    const fields = 'tweet.fields=author_id,referenced_tweets,created_at,conversation_id';
    const { data: comment } = await request(req, `/tweets/${id}?${fields}`);
    if (comment?.author_id !== req.session.account.id || !isId(parentId(comment))) {
      return res.status(400).json({ error: 'Use a reply that you published from the connected account.' });
    }
    const { data: parent, includes } = await request(req, `/tweets/${parentId(comment)}?tweet.fields=author_id,conversation_id&expansions=author_id`);
    if (!parent?.author_id || parent.author_id === req.session.account.id) {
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
    data.tracked.set(id, { id, authorId: parent.author_id, handle, threadId, conversationId, seed });
    data.threads.set(threadId, {
      id: threadId, kind: 'public', authorId: parent.author_id, handle,
      messages: [seed], unread: 0, updated: seed.date
    });
    data.lastSync = 0;
    data.publicSearches = new Map();
    res.status(201).json({ tracked: data.tracked.size });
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
      data.issues = [];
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

  router.post('/threads/:id/read', (req, res) => {
    if (req.body?.targetId === req.thread.targetId) req.thread.unread = 0;
    res.sendStatus(204);
  });

  router.post('/threads/:id/follow', async (req, res) => {
    const thread = req.thread;
    if (thread.publishedPost) return res.status(400).json({ error: 'Open the commenter’s profile on X to follow them.' });
    const result = await request(req, `/users/${req.session.account.id}/following`, requestBody({
      target_user_id: thread.authorId
    }));
    thread.follow = result.data?.following ? 'Following' : result.data?.pending_follow ? 'Requested' : null;
    res.json({ follow: thread.follow });
  });

  async function profilePosts(req) {
    const data = req.inboxState;
    const sessionPosts = [...data.published.values(), ...[...data.threads.values()].flatMap(thread =>
      thread.publishedPost ? [thread.publishedPost] : [])];
    if (data.agev0Timeline) return sessionPosts.concat([...data.agev0Timeline.values()]);
    if (req.session.provider === 'twitterapi' || (!index && !process.env.AGEV0_XAI_API_KEY?.trim())) return sessionPosts;
    if (!data.agev0Profile || Date.now() >= data.agev0Profile.expires) {
      const author = req.session.account.id;
      const query = 'max_results=50&exclude=retweets,replies&tweet.fields=author_id';
      const pending = request(req, `/users/${encodeURIComponent(author)}/tweets?${query}`).then(result =>
        (result.data || []).filter(post => isId(post.id) && post.author_id === author && typeof post.text === 'string')
          .map(post => ({ id: post.id, text: post.text, url: statusUrl(post.id) }))
      ).catch(() => []);
      data.agev0Profile = { pending, expires: Date.now() + 5 * 60_000 };
    }
    return sessionPosts.concat(await data.agev0Profile.pending);
  }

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
      const post = thread.publishedPost;
      const profile = (await profilePosts(req)).filter(source => !source.postScope || source.postScope === post.id);
      const input = { comment: target, parent, post, profile };
      let indexed = [];
      let unavailable = false;
      if (index) {
        const account = 'x:' + req.session.account.id;
        try {
          await index.indexPosts(account, [input.post, ...input.profile]);
        } catch {
          unavailable = true;
        }
        try {
          indexed = await index.retrieve(account, input, { keywordOnly: !process.env.AGEV0_XAI_API_KEY?.trim() });
        } catch {
          unavailable = true;
        }
      }
      const result = await draftReply({ ...input, indexed });
      if (unavailable) result.notice = 'The source index was partly unavailable. Review the excerpts before using this result.';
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
          data.tracked.set(id, { ...tracked, id });
        }
      }
      res.status(201).json({ thread });
    } finally {
      if (draft) draft.sending = false;
    }
  });

  return {
    router,
    registerPost(req, post) {
      const data = state(req);
      rememberPublished(data, [{ ...post, outgoing: true, date: new Date().toISOString() }]);
      data.lastSync = 0;
    },
    clear: id => sessions.delete(id)
  };
}
