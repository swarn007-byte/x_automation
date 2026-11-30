import crypto from 'node:crypto';
import express from 'express';
import session from 'express-session';

const host = process.env.HOST || '127.0.0.1';
const port = Number(process.env.PORT || 3000);
const mode = process.env.APP_MODE || 'demo';
if (!['demo', 'live'].includes(mode)) throw new Error('APP_MODE must be demo or live.');
const demo = mode === 'demo';
const clientId = process.env.X_CLIENT_ID;
const clientSecret = process.env.X_CLIENT_SECRET;
const redirectUri = process.env.X_REDIRECT_URI || `http://${host}:${port}/auth/x/callback`;
const origin = new URL(redirectUri).origin;
if (!demo && (!clientId || !process.env.SESSION_SECRET)) {
  throw new Error('Live mode requires X_CLIENT_ID and SESSION_SECRET.');
}

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '8kb' }));
app.use(express.static('public'));
app.use(session({
  name: 'x_prototype_sid',
  secret: process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex'),
  resave: false,
  saveUninitialized: false,
  cookie: { httpOnly: true, sameSite: 'lax', secure: origin.startsWith('https:'), maxAge: 2 * 60 * 60 * 1000 }
}));
app.use('/api', (req, res, next) => {
  res.set('Cache-Control', 'no-store');
  if (req.method === 'POST' && req.get('Origin') !== origin) {
    return res.status(403).json({ error: 'Open the prototype using its configured origin.' });
  }
  next();
});

const random = () => crypto.randomBytes(32).toString('base64url');
const demoPosts = [
  { id: '10001', username: 'FoundersSG', name: 'Founders Singapore', text: '@polluxa_demo, joining the Singapore founders meetup? Reply if you’d like the agenda.', eligible: true },
  { id: '10002', username: 'SGTech', name: 'Singapore Tech Community', text: 'Singapore startup events this week include an AI workshop and a networking evening.', eligible: false },
  { id: '10003', username: 'ProductCircle', name: 'Product Circle', text: 'Singapore product meetup: an evening of talks and demos for builders.', eligible: false }
];

const save = (req) => new Promise((resolve, reject) => req.session.save(err => err ? reject(err) : resolve()));
const regenerate = (req) => new Promise((resolve, reject) => req.session.regenerate(err => err ? reject(err) : resolve()));

async function xRequest(path, token, options = {}) {
  const upstream = await fetch(`https://api.x.com/2${path}`, {
    ...options,
    headers: { Authorization: `Bearer ${token}`, ...options.headers },
    signal: AbortSignal.timeout(12000)
  });
  const payload = await upstream.json().catch(() => ({}));
  if (!upstream.ok) {
    const messages = {
      401: 'X authorization expired or was revoked. Reconnect your account.',
      402: 'X rejected the request for billing. Check credits in the X Developer Console.',
      403: 'X denied this action. Check app permissions and, for replies, whether the target post is eligible.',
      429: 'X rate limit reached. Wait before trying again.'
    };
    const error = new Error(messages[upstream.status] || 'X could not complete this request.');
    error.status = [400, 401, 402, 403, 404, 429].includes(upstream.status) ? upstream.status : 502;
    const reset = upstream.headers.get('x-rate-limit-reset');
    if (reset && /^\d+$/.test(reset)) error.retryAfter = Math.max(1, Number(reset) - Math.floor(Date.now() / 1000));
    throw error;
  }
  return payload;
}

app.get('/api/session', (req, res) => res.json({ mode, account: req.session.account || null }));
app.get('/auth/x', async (req, res) => {
  if (demo) return res.redirect('/');
  const verifier = random();
  const state = random();
  req.session.oauth = { verifier, state, started: Date.now() };
  await save(req);
  const query = new URLSearchParams({
    response_type: 'code',
    client_id: clientId,
    redirect_uri: redirectUri,
    scope: 'tweet.read tweet.write users.read',
    state,
    code_challenge: crypto.createHash('sha256').update(verifier).digest('base64url'),
    code_challenge_method: 'S256'
  });
  res.redirect(`https://x.com/i/oauth2/authorize?${query}`);
});

app.get('/auth/x/callback', async (req, res) => {
  if (demo) return res.redirect('/');
  const oauth = req.session.oauth;
  const { state, code } = req.query;
  delete req.session.oauth;
  await save(req);
  if (!oauth || state !== oauth.state || typeof code !== 'string' || Date.now() - oauth.started > 10 * 60 * 1000) {
    return res.redirect('/?auth=invalid');
  }
  try {
    const body = new URLSearchParams({
      grant_type: 'authorization_code', code, redirect_uri: redirectUri, code_verifier: oauth.verifier
    });
    const headers = { 'Content-Type': 'application/x-www-form-urlencoded' };
    if (clientSecret) headers.Authorization = 'Basic ' + Buffer.from(`${clientId}:${clientSecret}`).toString('base64');
    else body.set('client_id', clientId);
    const response = await fetch('https://api.x.com/2/oauth2/token', {
      method: 'POST', headers, body, signal: AbortSignal.timeout(12000)
    });
    if (!response.ok) return res.redirect('/?auth=failed');
    const tokens = await response.json();
    if (typeof tokens.access_token !== 'string') return res.redirect('/?auth=failed');
    const { data } = await xRequest('/users/me', tokens.access_token);
    await regenerate(req);
    req.session.token = tokens.access_token;
    req.session.account = { id: data.id, username: data.username };
    await save(req);
    res.redirect('/');
  } catch {
    res.redirect('/?auth=failed');
  }
});

app.post('/api/demo/connect', async (req, res) => {
  if (!demo) return res.sendStatus(404);
  await regenerate(req);
  req.session.account = { id: 'demo', username: 'polluxa_demo' };
  res.json({ account: req.session.account });
});
app.post('/api/disconnect', (req, res, next) => req.session.destroy(err => {
  if (err) return next(err);
  res.clearCookie('x_prototype_sid').sendStatus(204);
}));

app.use(['/api/posts', '/api/replies'], (req, res, next) => {
  if (!req.session.account || (!demo && !req.session.token)) return res.status(401).json({ error: 'Connect X first.' });
  next();
});

app.get('/api/posts', async (req, res) => {
  const query = typeof req.query.q === 'string' ? req.query.q.trim() : '';
  if (!query || query.length > 512) return res.status(400).json({ error: 'Enter a search query of 1 to 512 characters.' });
  if (demo) {
    const terms = query.toLowerCase().match(/[a-z0-9]+/g) || [];
    return res.json({ posts: demoPosts.filter(post => terms.some(term => post.text.toLowerCase().includes(term))) });
  }
  const params = new URLSearchParams({
    query, max_results: '10', expansions: 'author_id', 'tweet.fields': 'created_at', 'user.fields': 'name,username'
  });
  const result = await xRequest(`/tweets/search/recent?${params}`, req.session.token);
  const users = new Map((result.includes?.users || []).map(user => [user.id, user]));
  const posts = (result.data || []).map(post => {
    const author = users.get(post.author_id);
    return { id: post.id, text: post.text, name: author?.name, username: author?.username, date: post.created_at, url: `https://x.com/i/status/${post.id}` };
  });
  res.json({ posts });
});

app.post('/api/replies', async (req, res) => {
  const { targetId, text } = req.body || {};
  if (typeof targetId !== 'string' || !/^\d{1,20}$/.test(targetId) ||
      typeof text !== 'string' || !text.trim() || [...text.trim()].length > 280) {
    return res.status(400).json({ error: 'Provide a valid target and a reply of 1 to 280 characters.' });
  }
  if (demo) {
    if (!demoPosts.some(post => post.id === targetId && post.eligible)) {
      return res.status(403).json({ error: 'This sample post is not eligible. Try the founders meetup post.' });
    }
    return res.status(201).json({ demo: true });
  }
  const result = await xRequest('/tweets', req.session.token, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: text.trim(), reply: { in_reply_to_tweet_id: targetId } })
  });
  res.status(201).json({ url: `https://x.com/i/status/${result.data.id}` });
});

app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  if (err.retryAfter) res.set('Retry-After', String(err.retryAfter));
  const status = err.status || 502;
  const message = err instanceof SyntaxError ? 'Invalid request body.'
    : err.status && err.status < 500 ? err.message : 'The service could not complete this request.';
  res.status(status).json({ error: message });
});

app.listen(port, host, () => console.log(`X prototype (${mode}): ${origin}`));
