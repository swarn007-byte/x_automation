import crypto from 'node:crypto';
import express from 'express';
import session from 'express-session';
import { createInbox } from './inbox.js';
import { createAgev0Demo } from './agev0-demo.js';
import { createAgev0Index } from './agev0-index.js';
import { createAgev0Library } from './agev0-library.js';
import { twitterApi } from './twitterapi.js';
import { createPublishing } from './publishing.js';

const host = process.env.HOST || '127.0.0.1';
const port = Number(process.env.PORT || 3000);
const tregToken = process.env.TREG_TOKEN?.trim();
const tregOrg = process.env.TREG_ORG?.trim();
const clientId = process.env.X_CLIENT_ID;
const clientSecret = process.env.X_CLIENT_SECRET;
const redirectUri = process.env.X_REDIRECT_URI || `http://${host}:${port}/auth/x/callback`;
const origin = new URL(redirectUri).origin;
const requestedHandle = (process.env.TWITTERAPI_HANDLE || '').trim().replace(/^@/, '');
const local = ['127.0.0.1', '::1'].includes(host) &&
  ['localhost', '127.0.0.1', '[::1]'].includes(new URL(origin).hostname);
const twitterConfig = {
  key: process.env.TWITTERAPI_KEY,
  cookies: process.env.TWITTERAPI_LOGIN_COOKIES,
  proxy: process.env.TWITTERAPI_PROXY
};
const twitter = twitterApi(twitterConfig);
const providers = {
  direct: Boolean(clientId),
  treg: Boolean(tregToken && local),
  twitterapi: Boolean(local && /^[A-Za-z0-9_]{1,15}$/.test(requestedHandle) &&
    twitterConfig.key && twitterConfig.cookies && twitterConfig.proxy)
};
if (!process.env.SESSION_SECRET) throw new Error('Set SESSION_SECRET in the local .env file.');

const app = express();
app.disable('x-powered-by');
app.use((req, res, next) => {
  if ((providers.treg || providers.twitterapi) && req.get('Host') !== new URL(origin).host) return res.sendStatus(403);
  next();
});
app.use(express.json({ limit: '8kb' }));
app.use(express.static('public'));
app.use(session({
  name: 'x_prototype_sid',
  secret: process.env.SESSION_SECRET,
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
const save = (req) => new Promise((resolve, reject) => req.session.save(err => err ? reject(err) : resolve()));
const regenerate = (req) => new Promise((resolve, reject) => req.session.regenerate(err => err ? reject(err) : resolve()));

async function saveXConnection(req) {
  req.session.connectedAt = new Date(Math.floor(Date.now() / 1000) * 1000).toISOString();
  try {
    await agev0Index?.profileCheckpoint('x:' + req.session.account.id, req.session.connectedAt);
  } catch {
    // Inbox sync can retry the same checkpoint if the database is temporarily unavailable.
  }
  await save(req);
}

function tregBillingDetails(payload, headers) {
  const fields = [payload, payload?.error, ...(Array.isArray(payload?.errors) ? payload.errors.slice(0, 5) : [])]
    .flatMap(value => typeof value === 'string' ? [value] :
      [value?.code, value?.type, value?.title, value?.detail, value?.message])
    .filter(value => typeof value === 'string').map(value => value.slice(0, 400));
  const message = fields.join(' ').replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[_-]/g, ' ');
  const reason = fields.some(value => /^https:\/\/api\.(?:x|twitter)\.com\/2\/problems\/(?:credits|usage-capped)\/?$/i.test(value))
    ? 'The response identifies an X API credits or usage limit.'
    : /minimum (?:required )?(?:balance|credits)|(?:balance|credits).{0,25}below.{0,15}minimum/i.test(message)
    ? 'The response mentions a minimum balance for this request.'
    : /(?:workspace|organization|organisation|org) (?:not found|mismatch|not authorized)|wrong (?:workspace|organization)/i.test(message)
    ? 'The response indicates a workspace or organization mismatch.'
    : /(?:insufficient|not enough) (?:available )?(?:credit|balance|fund)|credits? ?depleted|out of credits/i.test(message)
    ? 'The response reports insufficient available credits for this request.'
    : /billing (?:is )?(?:disabled|inactive|not enabled)|no active billing/i.test(message)
    ? 'The response says billing is inactive for this request.'
    : 'The response does not identify a verified billing cause.';
  const requestId = headers.get('x-treg-request-id') || headers.get('x-request-id') || headers.get('x-transaction-id');
  return {
    reason, workspace: tregOrg ? 'Explicit workspace (TREG_ORG set)' : 'Token default (TREG_ORG unset)',
    ...(/^[a-f0-9]{8,64}$|^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(requestId || '') && { requestId })
  };
}

async function xRequest(provider, path, token, options = {}) {
  const useTreg = provider === 'treg';
  const xUrl = `https://api.x.com/2${path}`;
  const headers = useTreg
    ? { 'X-Treg-Token': tregToken, ...(tregOrg && { 'X-Treg-Org': tregOrg }) }
    : { Authorization: `Bearer ${token}` };
  const upstream = await fetch(useTreg ? `https://treg.to/call/${xUrl}` : xUrl, {
    ...options,
    headers: { ...headers, ...options.headers },
    redirect: 'error',
    signal: AbortSignal.timeout(12000)
  });
  const payload = await upstream.json().catch(() => ({}));
  if (!upstream.ok) {
    const messages = {
      401: useTreg
        ? 'Check your Treg token and reconnect X in Treg.'
        : 'X authorization expired or was revoked. Reconnect your account.',
      402: useTreg
        ? 'Billing blocked this request. Check your Treg starter credit and X connection.'
        : 'X rejected the request for billing. Check credits in the X Developer Console.',
      403: path === '/media/upload' && useTreg
        ? 'Image upload was denied through Treg (HTTP 403). Check whether your Treg X connection supports media uploads. No post was published.'
        : path === '/media/upload'
        ? 'X denied the image upload (HTTP 403). Check the app’s write permissions in the X Developer Portal, then reconnect through Official X API. No post was published.'
        : 'X denied this action. Check the provider permissions or whether the target post is eligible.',
      429: 'X rate limit reached. Wait before trying again.'
    };
    const error = new Error(messages[upstream.status] || 'X could not complete this request.');
    error.status = [400, 401, 402, 403, 404, 429].includes(upstream.status) ? upstream.status : 502;
    error.upstreamStatus = upstream.status;
    if (useTreg && upstream.status === 402) error.billing = tregBillingDetails(payload, upstream.headers);
    const reset = upstream.headers.get('x-rate-limit-reset');
    if (reset && /^\d+$/.test(reset)) error.retryAfter = Math.max(1, Number(reset) - Math.floor(Date.now() / 1000));
    throw error;
  }
  return payload;
}

app.get('/api/session', (req, res) => res.json({ providers, provider: req.session.provider || null, account: req.session.account || null }));
app.post('/api/treg/connect', async (req, res) => {
  if (!providers.treg) return res.status(503).json({ error: 'Configure TREG_TOKEN for local access first.' });
  let data;
  try {
    data = (await xRequest('treg', '/users/me'))?.data;
  } catch (error) {
    const status = error.upstreamStatus;
    const workspace = tregOrg
      ? 'Check that TREG_ORG is the team slug for the workspace where you authorized X.'
      : 'If you use a personal token for a team, set TREG_ORG to that team’s slug in .env.';
    const guidance = {
      400: 'Treg rejected the X account lookup (HTTP 400). ' + workspace + ' Then check Authorize X in Treg.',
      401: 'Treg or X rejected authorization (HTTP 401). Check TREG_TOKEN in .env and reconnect X in Treg.',
      402: 'Treg could not complete the lookup (HTTP 402). Check your workspace’s credit balance and X connection.',
      403: 'Treg or X denied access (HTTP 403). Check that the token can use this workspace and that X is authorized. ' + workspace,
      404: 'The X account lookup returned HTTP 404. Check that X is authorized in the workspace used by your token. ' + workspace,
      429: 'The Treg or X rate limit was reached (HTTP 429). Wait before trying again.'
    };
    const message = guidance[status] || (status
      ? `The Treg X account lookup failed (HTTP ${status}). Try again shortly.`
      : error.name === 'TimeoutError'
        ? 'The Treg X account lookup timed out. Try again shortly.'
        : 'Could not complete the connection to Treg. Check that treg.to is reachable from this machine and try again.');
    if (error.retryAfter) res.set('Retry-After', String(error.retryAfter));
    return res.status(guidance[status] ? status : 502).json({ error: message });
  }
  if (typeof data?.id !== 'string' || !/^\d{1,20}$/.test(data.id) ||
      typeof data.username !== 'string' || !/^[A-Za-z0-9_]{1,15}$/.test(data.username)) {
    return res.status(502).json({
      error: 'Treg did not return a valid X profile. Open Authorize X in Treg and verify the account is connected in the selected workspace.'
    });
  }
  await regenerate(req);
  req.session.provider = 'treg';
  req.session.account = { id: data.id, username: data.username };
  await saveXConnection(req);
  res.json({ account: req.session.account });
});

app.post('/api/twitterapi/connect', async (req, res) => {
  if (!providers.twitterapi) return res.status(503).json({ error: 'Complete the local TwitterAPI.io setup first.' });
  const account = await twitter.profile(requestedHandle);
  await regenerate(req);
  req.session.provider = 'twitterapi';
  req.session.account = account;
  await save(req);
  res.json({ account: req.session.account });
});

app.get('/auth/x', async (req, res) => {
  if (!providers.direct) return res.redirect('/?auth=unconfigured');
  const verifier = random();
  const state = random();
  req.session.oauth = { verifier, state, started: Date.now() };
  await save(req);
  const query = new URLSearchParams({
    response_type: 'code',
    client_id: clientId,
    redirect_uri: redirectUri,
    scope: 'tweet.read tweet.write users.read follows.write dm.read dm.write media.write',
    state,
    code_challenge: crypto.createHash('sha256').update(verifier).digest('base64url'),
    code_challenge_method: 'S256'
  });
  res.redirect(`https://x.com/i/oauth2/authorize?${query}`);
});

app.get('/auth/x/callback', async (req, res) => {
  if (!providers.direct) return res.redirect('/?auth=unconfigured');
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
    const { data } = await xRequest('direct', '/users/me', tokens.access_token);
    await regenerate(req);
    req.session.provider = 'direct';
    req.session.token = tokens.access_token;
    if (typeof tokens.scope === 'string') req.session.scopes = tokens.scope.trim().split(/\s+/);
    req.session.account = { id: data.id, username: data.username };
    await saveXConnection(req);
    res.redirect('/');
  } catch {
    res.redirect('/?auth=failed');
  }
});

const agev0Index = createAgev0Index(process.env.AGEV0_DATABASE_URL?.trim(), process.env.AGEV0_EMBED_URL?.trim());
const inbox = createInbox((req, path, options) => req.session.provider === 'twitterapi'
  ? twitter.inboxRequest(path, options, req.session.account)
  : xRequest(req.session.provider, path, req.session.token, options), agev0Index);

app.post('/api/disconnect', (req, res, next) => {
  inbox.clear(req.sessionID);
  req.session.destroy(err => {
    if (err) return next(err);
    res.clearCookie('x_prototype_sid').sendStatus(204);
  });
});

app.use(['/api/posts', '/api/replies', '/api/inbox', '/api/publish', '/api/agev0/library/live'], (req, res, next) => {
  if (!req.session.account || !Object.hasOwn(providers, req.session.provider) || !providers[req.session.provider] ||
      (req.session.provider === 'direct' && !req.session.token)) return res.status(401).json({ error: 'Connect X first.' });
  next();
});

app.use('/api/inbox', inbox.router);
app.use('/api/agev0/demo', createAgev0Demo(agev0Index));
app.use('/api/agev0/library', createAgev0Library(agev0Index, local));
app.use('/api/publish', createPublishing({ xRequest, twitter, inbox }));

app.get('/api/posts', async (req, res) => {
  const query = typeof req.query.q === 'string' ? req.query.q.trim() : '';
  if (!query || query.length > 512) return res.status(400).json({ error: 'Enter a search query of 1 to 512 characters.' });
  if (req.session.provider === 'twitterapi') return res.json({ posts: await twitter.search(query) });
  const params = new URLSearchParams({
    query, max_results: '10', expansions: 'author_id', 'tweet.fields': 'created_at', 'user.fields': 'name,username'
  });
  const result = await xRequest(req.session.provider, `/tweets/search/recent?${params}`, req.session.token);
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
  if (req.session.provider === 'twitterapi') {
    const id = await twitter.reply(targetId, text.trim());
    return res.status(201).json({ url: `https://x.com/i/status/${id}` });
  }
  const result = await xRequest(req.session.provider, '/tweets', req.session.token, {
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

app.listen(port, host, () => console.log(`X prototype: ${origin}`));
