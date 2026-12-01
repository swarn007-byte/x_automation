const base = 'https://api.twitterapi.io';
const user = author => ({ id: author.id, username: author.userName });
function normalize(post, account) {
  const timestamp = Date.parse(post.createdAt);
  return {
    id: post.id, text: post.text, author_id: post.author?.id, conversation_id: post.conversationId,
    created_at: Number.isFinite(timestamp) ? new Date(timestamp).toISOString() : undefined,
    in_reply_to_user_id: post.inReplyToUserId ||
      (account && post.inReplyToUsername?.toLowerCase() === account.username.toLowerCase() ? account.id : undefined),
    referenced_tweets: post.inReplyToId ? [{ id: post.inReplyToId, type: 'replied_to' }] : []
  };
}

export function twitterApi({ key, cookies, proxy }) {
  async function request(path, body) {
    const multipart = body instanceof FormData;
    const response = await fetch(base + path, {
      method: body ? 'POST' : 'GET',
      headers: { 'X-API-Key': key, ...(body && !multipart && { 'Content-Type': 'application/json' }) },
      body: multipart ? body : body ? JSON.stringify(body) : undefined,
      redirect: 'error',
      signal: AbortSignal.timeout(30_000)
    });
    const payload = await response.json().catch(() => null);
    if (!response.ok || !payload || payload.status === 'error') {
      const errors = {
        401: 'TwitterAPI.io rejected its API key. Check local setup.',
        402: 'Check the TwitterAPI.io credit balance.',
        403: 'TwitterAPI.io denied this request. Check the posting session and account access.',
        429: 'TwitterAPI.io rate limit reached. Try again later.'
      };
      const error = new Error(errors[response.status] || 'TwitterAPI.io could not complete the request. Check its dashboard for details.');
      error.status = errors[response.status] ? response.status : 422;
      throw error;
    }
    return payload;
  }

  async function publish({ targetId, text, mediaIds = [] }) {
    const result = await request('/twitter/create_tweet_v2', {
      login_cookies: cookies, proxy, tweet_text: text,
      ...(targetId && { reply_to_tweet_id: targetId }),
      ...(mediaIds.length && { media_ids: mediaIds })
    });
    if (result.status !== 'success' || typeof result.tweet_id !== 'string' || !/^\d{1,20}$/.test(result.tweet_id)) {
      const error = new Error('TwitterAPI.io did not confirm publication. Check the X thread before retrying.');
      error.status = 422;
      throw error;
    }
    return result.tweet_id;
  }

  return {
    async profile(handle) {
      const { data } = await request('/twitter/user/info?' + new URLSearchParams({ userName: handle }));
      if (typeof data?.id !== 'string' || !/^\d{1,20}$/.test(data.id) ||
          data.userName?.toLowerCase() !== handle.toLowerCase()) {
        const error = new Error('TwitterAPI.io could not resolve the configured X handle.');
        error.status = 422;
        throw error;
      }
      return { id: data.id, username: data.userName };
    },
    async search(query) {
      const params = new URLSearchParams({ query, queryType: 'Latest' });
      const { tweets } = await request('/twitter/tweet/advanced_search?' + params);
      if (!Array.isArray(tweets)) throw new Error('Unexpected search response from TwitterAPI.io.');
      return tweets.filter(post => typeof post.id === 'string' && /^\d{1,20}$/.test(post.id))
        .slice(0, 10).map(post => ({
          id: post.id, text: post.text, name: post.author?.name, username: post.author?.userName,
          date: post.createdAt, url: `https://x.com/i/status/${post.id}`
        }));
    },
    publish,
    reply: (targetId, text) => publish({ targetId, text }),
    async uploadImage({ buffer, type }) {
      const form = new FormData();
      form.set('login_cookies', cookies);
      form.set('proxy', proxy);
      form.set('file', new Blob([buffer], { type }), 'upload.' + type.split('/')[1]);
      const result = await request('/twitter/upload_media_v2', form);
      return result.status === 'success' ? result.media_id : undefined;
    },
    async inboxRequest(path, options, account) {
      if (path === '/tweets' && options?.method === 'POST') {
        const body = JSON.parse(options.body);
        return { data: { id: await publish({ targetId: body.reply.in_reply_to_tweet_id, text: body.text }) } };
      }
      const url = new URL(path, base);
      if (/^\/tweets\/\d+$/.test(url.pathname)) {
        const id = url.pathname.split('/').at(-1);
        const { tweets } = await request('/twitter/tweets?tweet_ids=' + id);
        const post = tweets?.find(item => item.id === id);
        return { data: post ? normalize(post) : null, includes: { users: post?.author ? [user(post.author)] : [] } };
      }
      if (url.pathname !== '/tweets/search/recent') {
        const error = new Error('This connection supports public conversations only.');
        error.status = 403;
        throw error;
      }
      const params = url.searchParams;
      const since = params.get('since_id');
      const lower = since && /^\d{1,20}$/.test(since) ? BigInt(since) : 0n;
      // Query a one-second overlap so same-second replies are still included.
      const sinceTime = lower > 0n ? Number((lower >> 22n) + 1288834974657n) : 0;
      const search = new URLSearchParams({
        query: params.get('query') + (sinceTime ? ' since_time:' + Math.floor(sinceTime / 1000) : ''),
        queryType: 'Latest'
      });
      const cursor = params.get('next_token');
      if (cursor) search.set('cursor', cursor);
      const result = await request('/twitter/tweet/advanced_search?' + search);
      if (!Array.isArray(result.tweets)) throw new Error('Unexpected TwitterAPI.io inbox response.');
      const tweets = result.tweets.filter(post => typeof post.id === 'string' && /^\d{1,20}$/.test(post.id) && BigInt(post.id) > lower);
      const newest = tweets.reduce((id, post) => BigInt(post.id) > BigInt(id) ? post.id : id, '0');
      return {
        data: tweets.map(post => normalize(post, account)),
        includes: { users: tweets.flatMap(post => post.author ? [user(post.author)] : []) },
        meta: { newest_id: newest === '0' ? undefined : newest, next_token: tweets.length && result.has_next_page ? result.next_cursor : undefined }
      };
    }
  };
}
