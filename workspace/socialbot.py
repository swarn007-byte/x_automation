"""Review search results and authorize explicit replies to posts that summon the account."""
from urllib.parse import urlencode

from django.core import signing
from django.core.cache import cache
from django.http import JsonResponse
from twitter_text import parse_tweet

from . import providers
from .http import ApiError, api, body

SIGNING_SALT = 'workspace.socialbot.reply'
REVIEW_TTL = 30 * 60
ATTEMPT_TTL = 2 * 60 * 60
RESULT_LIMIT = 25


def summons_account(post, account, quoted_authors):
    author = post.get('author_id')
    refs = post.get('referenced_tweets') or []
    if not providers.is_id(author) or author == account['id'] or any(ref.get('type') == 'retweeted' for ref in refs):
        return False
    mentions = (post.get('entities') or {}).get('mentions') or []
    for mention in mentions:
        if mention.get('id'):
            if mention['id'] == account['id']:
                return True
        elif (mention.get('username') or '').lower() == account['username'].lower():
            return True
    return any(ref.get('type') == 'quoted' and quoted_authors.get(ref.get('id')) == account['id'] for ref in refs)


def signature_data(request, target):
    return [request.session.session_key, request.session['provider'], request.session['account']['id'], target]


@api(('GET',), connected=True)
def posts(request):
    query = request.GET.get('q', '').strip()
    if not 1 <= len(query) <= 512:
        raise ApiError('Enter a hashtag or keyword of 1 to 512 characters.', 400)

    if request.session['provider'] == 'twitterapi':
        rows = providers.twitter_search(query)['tweets'][:RESULT_LIMIT]
        return {'posts': [
            {'id': row['id'], 'text': row.get('text'), 'username': (row.get('author') or {}).get('userName'),
             'url': providers.status_url(row['id'])}
            for row in rows if providers.is_id(row.get('id'))
        ]}

    params = urlencode({
        'query': query, 'max_results': RESULT_LIMIT,
        'expansions': 'author_id,referenced_tweets.id,referenced_tweets.id.author_id',
        'tweet.fields': 'author_id,entities,referenced_tweets', 'user.fields': 'username',
    })
    payload = providers.request_for(request, '/tweets/search/recent?' + params)
    included = payload.get('includes') or {}
    users = {user['id']: user.get('username') for user in included.get('users') or []}
    quoted_authors = {post['id']: post.get('author_id') for post in included.get('tweets') or []}
    account = request.session['account']
    results = []
    for post in (payload.get('data') or [])[:RESULT_LIMIT]:
        target = post.get('id')
        if not providers.is_id(target):
            continue
        item = {'id': target, 'text': post.get('text'), 'username': users.get(post.get('author_id')),
                'url': providers.status_url(target)}
        if summons_account(post, account, quoted_authors):
            item['replyTicket'] = signing.dumps(signature_data(request, target), salt=SIGNING_SALT)
        results.append(item)
    return {'posts': results}


@api(('POST',), connected=True)
def reply(request):
    payload = body(request)
    target, text, ticket = payload.get('targetId'), payload.get('text'), payload.get('replyTicket')
    if not providers.is_id(target) or not isinstance(text, str) or not 1 <= len(text.strip()) <= 280:
        raise ApiError('Provide a post and a reply of 1 to 280 characters.', 400)
    text = text.strip()
    if not parse_tweet(text).valid:
        raise ApiError('Keep the reply within X’s 280-character limit.', 400)
    try:
        proof = signing.loads(ticket, salt=SIGNING_SALT, max_age=REVIEW_TTL) if isinstance(ticket, str) else None
    except signing.BadSignature:
        proof = None
    if proof != signature_data(request, target):
        raise ApiError('This reply could not be verified. Refresh SocialBot search or open the post on X.', 403)

    key = f"socialbot:{request.session['account']['id']}:{target}"
    if not cache.add(key, {'status': 'unconfirmed'}, timeout=ATTEMPT_TTL):
        previous = cache.get(key) or {'status': 'unconfirmed'}
        return JsonResponse({**previous, 'status': 'alreadySent'} if previous['status'] == 'sent' else previous)
    try:
        url = providers.reply_to_post(request, target, text)
    except ApiError as error:
        if error.status >= 500:
            return JsonResponse({'status': 'unconfirmed'})
        cache.delete(key)
        raise
    result = {'status': 'sent', 'url': url}
    cache.set(key, result, ATTEMPT_TTL)
    return JsonResponse(result, status=201)
