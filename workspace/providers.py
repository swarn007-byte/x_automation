"""HTTP adapters, all using server-side credentials and bounded requests."""
import os
import re
import time
from datetime import UTC, datetime
from email.utils import parsedate_to_datetime
from urllib.parse import parse_qs, urlencode, urlsplit

import requests
from django.conf import settings

from .http import ApiError


def env(key):
    return os.getenv(key, '').strip()


def is_id(value):
    return isinstance(value, str) and bool(re.fullmatch(r'[0-9]{1,20}', value))


def status_url(post_id):
    return f'https://x.com/i/status/{post_id}'


def reply_to_post(request, target, text):
    result = request_for(request, '/tweets', {'text': text, 'reply': {'in_reply_to_tweet_id': target}})
    post_id = (result.get('data') or {}).get('id')
    if not is_id(post_id):
        raise ApiError('The provider did not confirm the reply. Check X before retrying.')
    return status_url(post_id)


def available():
    return {
        'direct': bool(env('X_CLIENT_ID')),
        'treg': bool(settings.LOCAL_PROVIDER and env('TREG_TOKEN')),
        'twitterapi': bool(settings.LOCAL_PROVIDER and re.fullmatch(r'[A-Za-z0-9_]{1,15}', env('TWITTERAPI_HANDLE').lstrip('@'))
                           and all(env(key) for key in ('TWITTERAPI_KEY', 'TWITTERAPI_LOGIN_COOKIES', 'TWITTERAPI_PROXY'))),
    }


def fetch(method, url, *, timeout=12, **kwargs):
    try:
        return requests.request(method, url, timeout=timeout, allow_redirects=False, **kwargs)
    except requests.RequestException as error:
        raise ApiError('The upstream service could not be reached.') from error


def json_body(response):
    try:
        result = response.json()
    except ValueError:
        return {}
    return result if isinstance(result, dict) else {}


def billing_details(payload, headers):
    entries = [payload, payload.get('error')] + (payload['errors'][:5] if isinstance(payload.get('errors'), list) else [])
    texts = []
    for entry in entries:
        if isinstance(entry, dict):
            texts.extend(str(entry.get(field, ''))[:400] for field in ('code', 'type', 'title', 'detail', 'message'))
        elif isinstance(entry, str):
            texts.append(entry[:400])
    words = re.sub(r'([a-z])([A-Z])', r'\1 \2', ' '.join(texts)).lower().replace('_', ' ').replace('-', ' ')
    reason = 'The response does not identify a verified billing cause.'
    if any(re.fullmatch(r'https://api\.(x|twitter)\.com/2/problems/(credits|usage-capped)/?', item) for item in texts):
        reason = 'The response identifies an X API credits or usage limit.'
    else:
        for pattern, message in [
            (r'minimum (required )?(balance|credits)', 'The response mentions a minimum balance for this request.'),
            (r'(workspace|organi[sz]ation|org) (not found|mismatch|not authorized)', 'The response indicates a workspace or organization mismatch.'),
            (r'(insufficient|not enough) (available )?(credit|balance|fund)|credits? depleted|out of credits', 'The response reports insufficient available credits for this request.'),
            (r'billing (is )?(disabled|inactive|not enabled)|no active billing', 'The response says billing is inactive for this request.'),
        ]:
            if re.search(pattern, words):
                reason = message
                break
    result = {'reason': reason, 'workspace': 'Explicit workspace (TREG_ORG set)' if env('TREG_ORG') else 'Token default (TREG_ORG unset)'}
    identifier = headers.get('x-treg-request-id') or headers.get('x-request-id') or headers.get('x-transaction-id')
    if identifier and re.fullmatch(r'[a-fA-F0-9]{8,64}|[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12}', identifier):
        result['requestId'] = identifier
    return result


def x_request(provider, path, token=None, payload=None):
    url = 'https://api.x.com/2' + path
    treg = provider == 'treg'
    if treg:
        headers = {'X-Treg-Token': env('TREG_TOKEN')}
        if env('TREG_ORG'):
            headers['X-Treg-Org'] = env('TREG_ORG')
        url = 'https://treg.to/call/' + url
    else:
        headers = {'Authorization': f'Bearer {token}'}
    response = fetch('POST' if payload is not None else 'GET', url, headers=headers, json=payload)
    result = json_body(response)
    if 200 <= response.status_code < 300:
        return result
    status = response.status_code
    messages = {
        401: 'Check your Treg token and reconnect X in Treg.' if treg else 'X authorization expired or was revoked. Reconnect your account.',
        402: 'Billing blocked this request. Check your Treg workspace and X connection.' if treg else 'Check credits in the X Developer Console.',
        403: ('X denied this image upload. Check media.write and the connected provider. No post was published.'
              if path == '/media/upload' else 'X denied this action. Check the provider permissions and target eligibility.'),
        404: 'X could not find this resource.',
        429: 'X rate limit reached. Wait before trying again.',
    }
    error = ApiError(messages.get(status, 'X could not complete this request.'),
                     status if status in (400, 401, 402, 403, 404, 429) else 502, status,
                     billing_details(result, response.headers) if treg and status == 402 else None)
    reset = response.headers.get('x-rate-limit-reset', '')
    if reset.isdigit():
        error.retry_after = max(1, int(reset) - int(time.time()))
    raise error


def twitter_request(path, payload=None, files=None):
    response = fetch('POST' if payload is not None else 'GET', 'https://api.twitterapi.io' + path,
                     headers={'X-API-Key': env('TWITTERAPI_KEY')}, timeout=30,
                     json=payload if not files else None, files=files, data=payload if files else None)
    data = json_body(response)
    if not (200 <= response.status_code < 300) or not data or data.get('status') == 'error':
        status = response.status_code
        raise ApiError('TwitterAPI.io could not complete the request. Check its dashboard.',
                       status if status in (401, 402, 403, 429) else 422, status)
    return data


def twitter_account():
    handle = env('TWITTERAPI_HANDLE').lstrip('@')
    data = twitter_request('/twitter/user/info?' + urlencode({'userName': handle})).get('data') or {}
    if not is_id(data.get('id')) or (data.get('userName') or '').lower() != handle.lower():
        raise ApiError('TwitterAPI.io could not resolve the configured X handle.', 422)
    return {'id': data['id'], 'username': data['userName']}


def twitter_publish(text, target=None, media=None):
    payload = {'login_cookies': env('TWITTERAPI_LOGIN_COOKIES'), 'proxy': env('TWITTERAPI_PROXY'), 'tweet_text': text}
    if target:
        payload['reply_to_tweet_id'] = target
    if media:
        payload['media_ids'] = media
    response = twitter_request('/twitter/create_tweet_v2', payload)
    if response.get('status') != 'success' or not is_id(response.get('tweet_id')):
        raise ApiError('TwitterAPI.io did not confirm publication. Check X before retrying.', 422)
    return response['tweet_id']


def twitter_upload(data, mime):
    result = twitter_request('/twitter/upload_media_v2',
                             {'login_cookies': env('TWITTERAPI_LOGIN_COOKIES'), 'proxy': env('TWITTERAPI_PROXY')},
                             {'file': ('upload.'+mime.split('/')[-1], data, mime)})
    return result.get('media_id') if result.get('status') == 'success' else None


def twitter_search(query, cursor=None):
    params = {'query': query, 'queryType': 'Latest'}
    if cursor:
        params['cursor'] = cursor
    result = twitter_request('/twitter/tweet/advanced_search?' + urlencode(params))
    if not isinstance(result.get('tweets'), list):
        raise ApiError('Unexpected TwitterAPI.io search response.')
    return result


def twitter_normalize(post, account):
    author = post.get('author') or {}
    try:
        date = parsedate_to_datetime(post.get('createdAt')).isoformat()
    except (TypeError, ValueError):
        date = datetime.now(UTC).isoformat()
    parent = post.get('inReplyToId')
    return {'id': post.get('id'), 'text': post.get('text'), 'author_id': author.get('id'),
            'conversation_id': post.get('conversationId'), 'created_at': date,
            'in_reply_to_user_id': post.get('inReplyToUserId') or (
                account['id'] if (post.get('inReplyToUsername') or '').lower() == account['username'].lower() else None),
            'referenced_tweets': [{'id': parent, 'type': 'replied_to'}] if parent else []}


def request_for(request, path, payload=None):
    if request.session.get('provider') != 'twitterapi':
        return x_request(request.session['provider'], path, request.session.get('token'), payload)
    if path == '/tweets' and payload:
        return {'data': {'id': twitter_publish(payload['text'], payload['reply']['in_reply_to_tweet_id'])}}
    url = urlsplit(path)
    account = request.session['account']
    if re.fullmatch(r'/tweets/[0-9]{1,20}', url.path):
        post_id = url.path.split('/')[-1]
        tweets = twitter_request('/twitter/tweets?tweet_ids=' + post_id).get('tweets') or []
        match = next((post for post in tweets if post['id'] == post_id), None)
        author = match.get('author') if match else None
        return {'data': twitter_normalize(match, account) if match else None,
                'includes': {'users': [{'id': author['id'], 'username': author.get('userName')}] if author else []}}
    if url.path != '/tweets/search/recent':
        raise ApiError('This connection supports public conversations only.', 403)
    params = {k: v[0] for k, v in parse_qs(url.query).items()}
    lower = int(params['since_id']) if is_id(params.get('since_id')) else 0
    since_time = ((lower >> 22) + 1288834974657) // 1000
    query = params['query'] + (f' since_time:{since_time}' if lower else '')
    result = twitter_search(query, params.get('next_token'))
    tweets = [post for post in result['tweets'] if is_id(post.get('id')) and int(post['id']) > lower]
    return {'data': [twitter_normalize(post, account) for post in tweets],
            'includes': {'users': [{'id': p['author']['id'], 'username': p['author'].get('userName')} for p in tweets if p.get('author')]},
            'meta': {'newest_id': max((p['id'] for p in tweets), key=int, default=None),
                     'next_token': result.get('next_cursor') if result.get('has_next_page') else None}}
