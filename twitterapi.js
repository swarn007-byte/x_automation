const base = 'https://api.twitterapi.io';

export function twitterApi({ key, cookies, proxy }) {
  async function request(path, body) {
    const response = await fetch(base + path, {
      method: body ? 'POST' : 'GET',
      headers: { 'X-API-Key': key, ...(body && { 'Content-Type': 'application/json' }) },
      body: body ? JSON.stringify(body) : undefined,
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

  return {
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
    async reply(targetId, text) {
      const result = await request('/twitter/create_tweet_v2', {
        login_cookies: cookies, proxy, tweet_text: text, reply_to_tweet_id: targetId
      });
      if (result.status !== 'success' || typeof result.tweet_id !== 'string' || !/^\d{1,20}$/.test(result.tweet_id)) {
        const error = new Error('TwitterAPI.io did not confirm publication. Check the X thread before retrying.');
        error.status = 422;
        throw error;
      }
      return result.tweet_id;
    }
  };
}
