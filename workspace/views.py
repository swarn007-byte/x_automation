"""Django view handlers for the browser's existing JSON and upload API."""
import base64
import hashlib
import json
import re
import secrets
import time
from pathlib import Path
from urllib.parse import urlencode
from uuid import uuid4

import psycopg
import regex
from django.conf import settings
from django.http import HttpResponse, JsonResponse
from django.shortcuts import redirect
from twitter_text import parse_tweet

from . import inbox, providers, storage
from .documents import MAX_DOCUMENT_BYTES, read_document
from .drafting import draft_reply
from .http import ApiError, api, body

DEMO = json.loads(Path(__file__).with_name('demo_data.json').read_text())
SCOPES = 'tweet.read tweet.write users.read follows.write dm.read dm.write media.write'


def connect_account(request, provider, profile, token=None, scopes=None):
    if not providers.is_id(profile.get('id')) or not re.fullmatch(r'[A-Za-z0-9_]{1,15}', profile.get('username') or ''):
        raise ApiError('The provider did not return a valid X profile.')
    inbox.clear(request)
    request.session.cycle_key()
    account = {'id': profile['id'], 'username': profile['username']}
    request.session.clear()
    request.session.update({'provider': provider, 'account': account, 'connectedAt': inbox.now()})
    if token:
        request.session['token'] = token
    if scopes is not None:
        request.session['scopes'] = scopes
    if storage.enabled() and provider in ('direct', 'treg'):
        try:
            storage.checkpoint('x:' + account['id'], request.session['connectedAt'])
        except psycopg.Error:
            pass
    return account


@api(('GET',))
def session_info(request):
    return {'providers': providers.available(), 'provider': request.session.get('provider'), 'account': request.session.get('account')}


@api(('POST',))
def provider_connect(request, provider):
    if not providers.available().get(provider) or provider not in ('treg', 'twitterapi'):
        raise ApiError('Configure this provider in your local .env file.', 503)
    if provider == 'twitterapi':
        profile = providers.twitter_account()
    else:
        try:
            profile = providers.x_request('treg', '/users/me').get('data') or {}
        except ApiError as error:
            guidance = {
                400: 'Check the X connection in the workspace used by your Treg token.',
                401: 'Check TREG_TOKEN and reconnect X in Treg.',
                402: 'Check credits and the X connection in the selected Treg workspace.',
                403: 'Check token permissions and the X authorization in Treg.',
                404: 'Confirm X is connected in the workspace used by your token. Use TREG_ORG if your personal token targets a team.',
                429: 'Wait before retrying.',
            }
            if error.upstream in guidance:
                raise ApiError(f'Treg account lookup failed (HTTP {error.upstream}). {guidance[error.upstream]}', error.status) from error
            raise
    return {'account': connect_account(request, provider, profile)}


@api(('GET',))
def x_authorize(request):
    if not providers.available()['direct']:
        return redirect('/?auth=unconfigured')
    verifier, state = secrets.token_urlsafe(32), secrets.token_urlsafe(32)
    request.session['oauth'] = {'verifier': verifier, 'state': state, 'started': time.time()}
    challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).decode().rstrip('=')
    return redirect('https://x.com/i/oauth2/authorize?' + urlencode({
        'response_type': 'code', 'client_id': providers.env('X_CLIENT_ID'), 'redirect_uri': settings.X_REDIRECT_URI,
        'scope': SCOPES, 'state': state, 'code_challenge': challenge, 'code_challenge_method': 'S256',
    }))


@api(('GET',))
def x_callback(request):
    if not providers.available()['direct']:
        return redirect('/?auth=unconfigured')
    oauth = request.session.pop('oauth', None)
    state, code = request.GET.get('state'), request.GET.get('code')
    if not oauth or not state or not secrets.compare_digest(oauth['state'], state) or not code or time.time() - oauth['started'] > 600:
        return redirect('/?auth=invalid')
    payload = {'grant_type': 'authorization_code', 'code': code,
               'redirect_uri': settings.X_REDIRECT_URI, 'code_verifier': oauth['verifier']}
    client, secret = providers.env('X_CLIENT_ID'), providers.env('X_CLIENT_SECRET')
    auth = (client, secret) if secret else None
    if not secret:
        payload['client_id'] = client
    try:
        response = providers.fetch('POST', 'https://api.x.com/2/oauth2/token', data=payload, auth=auth)
        tokens = providers.json_body(response)
        token = tokens.get('access_token')
        if response.status_code != 200 or not isinstance(token, str) or not token:
            return redirect('/?auth=failed')
        profile = providers.x_request('direct', '/users/me', token).get('data') or {}
        scopes = tokens.get('scope')
        connect_account(request, 'direct', profile, token, scopes.split() if isinstance(scopes, str) else None)
    except ApiError:
        return redirect('/?auth=failed')
    return redirect('/')


@api(('POST',))
def disconnect(request):
    inbox.clear(request)
    request.session.flush()
    return HttpResponse(status=204)


@api(('GET',), connected=True)
def search_posts(request):
    query = request.GET.get('q', '').strip()
    if not 1 <= len(query) <= 512:
        raise ApiError('Enter a search query of 1 to 512 characters.', 400)
    if request.session['provider'] == 'twitterapi':
        result = providers.twitter_search(query)
        return {'posts': [{'id': post['id'], 'text': post.get('text'), 'name': (post.get('author') or {}).get('name'),
                           'username': (post.get('author') or {}).get('userName'), 'date': post.get('createdAt'),
                           'url': providers.status_url(post['id'])} for post in result['tweets'][:10] if providers.is_id(post.get('id'))]}
    result = providers.request_for(request, '/tweets/search/recent?' + urlencode({
        'query': query, 'max_results': '10', 'expansions': 'author_id', 'tweet.fields': 'created_at', 'user.fields': 'name,username',
    }))
    users = {user['id']: user for user in result.get('includes', {}).get('users', [])}
    return {'posts': [{'id': post['id'], 'text': post.get('text'), 'name': users.get(post.get('author_id'), {}).get('name'),
                       'username': users.get(post.get('author_id'), {}).get('username'), 'date': post.get('created_at'),
                       'url': providers.status_url(post['id'])} for post in result.get('data') or [] if providers.is_id(post.get('id'))]}


@api(('POST',), connected=True)
def search_reply(request):
    data = body(request)
    target, text = data.get('targetId'), data.get('text')
    if not providers.is_id(target) or not isinstance(text, str) or not 1 <= len(text.strip()) <= 280:
        raise ApiError('Provide a valid target and a reply of 1 to 280 characters.', 400)
    result = providers.request_for(request, '/tweets', {'text': text.strip(), 'reply': {'in_reply_to_tweet_id': target}})
    post_id = (result.get('data') or {}).get('id')
    if not providers.is_id(post_id):
        raise ApiError('The provider did not confirm the reply. Check X before retrying.')
    return JsonResponse({'url': providers.status_url(post_id)}, status=201)


def post_text(data):
    text, hashtags = data.get('text', ''), data.get('hashtags', '')
    if not isinstance(text, str) or not isinstance(hashtags, str):
        raise ApiError('Provide post text and hashtags as text labels.', 400)
    tags = ['#' + tag.removeprefix('#') for tag in regex.split(r'[\s,]+', hashtags.strip()) if tag]
    if len(tags) > 20 or any(not regex.fullmatch(r'#[\p{L}\p{M}\p{N}_]+', tag) or not regex.search(r'[\p{L}_]', tag) for tag in tags):
        raise ApiError('Use hashtags made of letters, numbers or underscores.', 400)
    seen = {tag.lower() for tag in regex.findall(r'#[\p{L}\p{M}\p{N}_]+', text)}
    extra = []
    for tag in tags:
        if tag.lower() not in seen:
            extra.append(tag)
            seen.add(tag.lower())
    return '\n\n'.join(filter(None, [text.strip(), ' '.join(extra)]))


def image_mime(data):
    if data.startswith(b'\xff\xd8\xff'):
        return 'image/jpeg'
    if data.startswith(b'\x89PNG\r\n\x1a\n'):
        return 'image/png'
    if data[:4] == b'RIFF' and data[8:12] == b'WEBP':
        return 'image/webp'
    raise ApiError('Use JPEG, PNG or WebP images.', 400)


@api(('POST',), connected=True)
def publish(request):
    text = post_text(body(request))
    if text and not parse_tweet(text).valid:
        raise ApiError('Keep the post, including hashtags, within X’s 280-character limit.', 400)
    files = request.FILES.getlist('images')
    if len(files) > 4 or any(file.size > 5_000_000 for file in files) or len(files) != sum(len(values) for _, values in request.FILES.lists()):
        raise ApiError('Attach up to four JPEG, PNG or WebP images, each no larger than 5 MB.', 400)
    images = [(data, image_mime(data)) for data in (file.read() for file in files)]
    if not text and not images:
        raise ApiError('Add text, a hashtag or an image before publishing.', 400)
    provider = request.session['provider']
    if images and provider == 'direct' and 'scopes' in request.session and 'media.write' not in request.session['scopes']:
        raise ApiError('Reconnect X to grant media.write. No post was published.', 403)
    session = inbox.state(request)
    if not session.lock.acquire(blocking=False):
        raise ApiError('Another Inbox action is already running. Wait for it to finish.', 409)
    try:
        media = []
        for data, mime in images:
            if provider == 'twitterapi':
                identifier = providers.twitter_upload(data, mime)
            else:
                result = providers.request_for(request, '/media/upload',
                    {'media': base64.b64encode(data).decode(), 'media_category': 'tweet_image'})
                identifier = (result.get('data') or {}).get('id')
            if not providers.is_id(identifier):
                raise ApiError('The provider did not confirm the image upload. No post was published.', 422)
            media.append(identifier)
        try:
            if provider == 'twitterapi':
                post_id = providers.twitter_publish(text, media=media)
            else:
                data = {'text': text} if text else {}
                if media:
                    data['media'] = {'media_ids': media}
                post_id = (providers.request_for(request, '/tweets', data).get('data') or {}).get('id')
        except ApiError as error:
            if error.status >= 500:
                raise ApiError('Could not confirm publication. Check X before trying again.') from error
            raise
        if not providers.is_id(post_id):
            raise ApiError('The provider did not confirm publication. Check X before trying again.', 422)
        inbox.register_post(request, post_id, text)
        return JsonResponse({'id': post_id, 'url': providers.status_url(post_id)}, status=201)
    finally:
        session.lock.release()


inbox_status = api(('GET',), connected=True)(inbox.read_inbox)


@api(('POST',), connected=True)
def track_post(request):
    data = inbox.state(request)
    with data.lock:
        inbox.restore(request, data)
        try:
            thread = inbox.track(request, data, body(request).get('comment'))
        except ApiError as error:
            if error.billing:
                raise ApiError('Treg rejected the selected post lookup (HTTP 402). ' + error.billing['reason'], 402) from error
            raise
        inbox.save(request, data)
        return JsonResponse({'threadId': thread, 'tracked': len(data.tracked)}, status=201)


@api(('POST',), connected=True)
def dm_access(request):
    if request.session['provider'] == 'twitterapi':
        raise ApiError('Use Official X API or Treg for DMs.', 403)
    data = inbox.state(request)
    with data.lock:
        data.dms = body(request).get('enabled') is True
        data.last_sync = float('-inf')
        if not data.dms:
            data.threads = {key: thread for key, thread in data.threads.items() if thread['kind'] != 'dm'}
            data.dm_error = None
            data.issues = [issue for issue in data.issues if not issue.startswith('DM inbox:')]
        return {'enabled': data.dms}


@api(('POST',), connected=True)
def thread_action(request, thread_id, action):
    data = inbox.state(request)
    with data.lock:
        inbox.restore(request, data)
        thread = data.threads.get(thread_id)
        if not thread or (thread['kind'] == 'dm' and not data.dms):
            raise ApiError('Conversation is unavailable in this session.', 404)
        payload = body(request)
        if action == 'read':
            if thread.get('targetId') and payload.get('targetId') == thread['targetId']:
                thread.update(unread=0, readThrough={'id': thread['targetId'], 'date': thread['targetDate']})
                data.mark(thread)
                inbox.save(request, data)
            return HttpResponse(status=204)
        if action == 'follow':
            if thread.get('publishedPost'):
                raise ApiError('Open the commenter’s profile on X to follow them.', 400)
            author = request.session['account']['id']
            result = (providers.request_for(request, f'/users/{author}/following',
                      {'target_user_id': thread['authorId']}).get('data') or {})
            thread['follow'] = 'Following' if result.get('following') else 'Requested' if result.get('pending_follow') else None
            data.mark(thread)
            inbox.save(request, data)
            return {'follow': thread['follow']}
        if action == 'draft':
            result = inbox.create_draft(request, data, thread, payload.get('targetId'))
            inbox.save(request, data)
            return result
        reply = inbox.reply(request, data, thread, payload)
        inbox.save(request, data)
        return JsonResponse({'thread': reply}, status=201)


@api(('GET',))
def demo_data(request):
    return DEMO


@api(('POST',))
def demo_draft(request):
    requested = body(request).get('commentId')
    comments = {entry['id']: entry for entry in DEMO['comments']}
    comment = comments.get(requested) if isinstance(requested, str) else None
    if not comment:
        raise ApiError('Select a demo comment first.', 404)
    parent = comments.get(comment.get('parentId'))
    indexed, unavailable = [], False
    if storage.enabled() and (account := request.session.get('agev0DemoAccount')):
        try:
            indexed = storage.retrieve(account, comment, parent, DEMO['post'], keyword_only=True)
        except psycopg.Error:
            unavailable = True
    result = draft_reply(comment, parent, DEMO['post'], DEMO['profile'], indexed, demo=True)
    if unavailable:
        result['notice'] = 'The source index is unavailable. This result uses the demo posts.'
    return result


def library_account(request, mode):
    if mode == 'live':
        provider = request.session.get('provider')
        if (not request.session.get('account') or not providers.available().get(provider) or
                (provider == 'direct' and not request.session.get('token'))):
            raise ApiError('Connect X to manage this source library.', 401)
        return inbox.account_scope(request)
    if mode == 'demo' and settings.LOCAL_PROVIDER:
        if storage.enabled() and not request.session.get('agev0DemoAccount'):
            request.session['agev0DemoAccount'] = 'demo:' + str(uuid4())
        return request.session.get('agev0DemoAccount')
    raise ApiError('Connect X to manage this source library.', 401)


@api(('GET', 'POST'))
def library(request, mode, remove=False):
    account = library_account(request, mode)
    if remove and request.method != 'POST':
        return JsonResponse({'error': 'Method not allowed.'}, status=405, headers={'Allow': 'POST'})
    if not storage.enabled():
        if request.method == 'GET':
            return {'enabled': False, 'documents': []}
        raise ApiError('Configure AGEV0_DATABASE_URL to index documents.', 503)
    try:
        if remove:
            source_id = body(request).get('id')
            if not isinstance(source_id, str) or not re.fullmatch(r'doc-[a-f0-9]{64}', source_id) or not storage.remove_document(account, source_id):
                raise ApiError('That document is no longer in this library.', 404)
        elif request.method == 'POST':
            files = request.FILES.getlist('document')
            if len(files) != 1 or not 0 < files[0].size <= MAX_DOCUMENT_BYTES:
                raise ApiError('Upload one non-empty PDF, DOCX or TXT file of up to 5 MB.', 400)
            scope = request.POST.get('postId', '')
            if scope and not providers.is_id(scope):
                raise ApiError('Use a numeric X post ID or leave it blank.', 400)
            raw = files[0].read()
            label, chunks = read_document(files[0].name, raw)
            storage.index_document(account, label, raw, scope or None, chunks)
        return JsonResponse({'enabled': True, 'documents': storage.documents(account)},
                            status=201 if request.method == 'POST' and not remove else 200)
    except psycopg.Error as error:
        raise ApiError('The source library is temporarily unavailable.', 503) from error
