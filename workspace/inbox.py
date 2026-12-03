"""Inbox sync, thread grouping, notifications data and per-session draft provenance."""
import re
import time
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from datetime import UTC, datetime
from threading import Lock, RLock
from urllib.parse import quote, urlencode, urlsplit
from uuid import uuid4

import psycopg

from . import storage
from .drafting import draft_reply, model_provider
from .http import ApiError
from .providers import is_id, request_for, status_url

FIELDS = 'author_id,conversation_id,created_at,in_reply_to_user_id,referenced_tweets'


def now():
    return datetime.now(UTC).isoformat(timespec='seconds').replace('+00:00', 'Z')


def parent_id(post):
    return next((ref.get('id') for ref in post.get('referenced_tweets', []) if ref.get('type') == 'replied_to'), None)


def status_id(value):
    if is_id(value):
        return value
    if isinstance(value, str):
        try:
            url = urlsplit(value.strip())
            if url.scheme == 'https' and url.hostname in ('x.com', 'www.x.com', 'twitter.com', 'www.twitter.com'):
                match = re.search(r'/status/([0-9]{1,20})/?$', url.path)
                return match[1] if match else None
        except ValueError:
            pass
    return None


def post_message(post):
    return {'id': post['id'], 'text': post.get('text') or '', 'url': status_url(post['id']),
            'date': post.get('created_at') or now(), 'outgoing': True}


def own_root(post, post_id, author):
    if (post and post.get('id') == post_id and post.get('author_id') == author and not parent_id(post)
            and post.get('conversation_id') in (None, post_id)):
        return post_message(post)
    return None


@dataclass
class Inbox:
    touched: float = field(default_factory=time.monotonic)
    lock: RLock = field(default_factory=RLock)
    threads: dict = field(default_factory=dict)
    tracked: dict = field(default_factory=dict)
    published: dict = field(default_factory=dict)
    timeline: dict = field(default_factory=dict)
    drafts: dict = field(default_factory=dict)
    searches: dict = field(default_factory=dict)
    dirty: set = field(default_factory=set)
    issues: list = field(default_factory=list)
    checks: list = field(default_factory=list)
    last_sync: float = float('-inf')
    storage_error: bool = False
    restored: bool = False
    dms: bool = False
    dm_error: int | None = None
    public_error: int | None = None
    source_sync: dict | None = None
    checkpoint: dict | None = None
    sweep: dict | None = None

    def root(self, post_id):
        return self.threads.get('public-' + str(post_id), {}).get('publishedPost') or self.published.get(post_id)

    def remember(self, posts):
        self.published.update({post['id']: post for post in posts})
        self.published = dict(sorted(self.published.items(), key=lambda item: int(item[0]))[-10:])

    def mark(self, thread):
        if thread['kind'] == 'public':
            self.dirty.add(thread['id'])

    def thread_for(self, thread_id, kind, seed=None, **metadata):
        if thread_id not in self.threads:
            if len(self.threads) >= 75:
                oldest = min(self.threads, key=lambda key: self.threads[key].get('updated', ''))
                self.threads.pop(oldest)
            self.threads[thread_id] = {'id': thread_id, 'kind': kind, 'messages': [seed] if seed else [],
                                       'unread': 0, 'updated': seed['date'] if seed else now(), **metadata}
        return self.threads[thread_id]

    def add(self, thread, message):
        if any(message['id'] == item['id'] for item in thread['messages']):
            return
        thread['messages'].append(message)
        thread['messages'].sort(key=storage.message_order)
        if not thread.get('publishedPost'):
            thread['messages'] = thread['messages'][-40:]
        if not message.get('outgoing'):
            thread['unread'] += 1
            if message['date'] >= thread.get('targetDate', ''):
                thread.update(targetId=message['id'], targetDate=message['date'])
        thread['updated'] = max(thread['updated'], message['date'])
        self.mark(thread)


_sessions = {}
_sessions_lock = Lock()


def state(request):
    key = request.session.session_key
    with _sessions_lock:
        cutoff = time.monotonic() - 7200
        for old in [key for key, value in _sessions.items() if value.touched < cutoff]:
            _sessions.pop(old)
        inbox = _sessions.setdefault(key, Inbox())
        inbox.touched = time.monotonic()
        return inbox


def clear(request):
    with _sessions_lock:
        _sessions.pop(request.session.session_key, None)


def account_scope(request):
    return 'x:' + request.session['account']['id']


def restore(request, inbox):
    if not storage.enabled() or inbox.restored:
        return
    try:
        for thread in storage.load_threads(account_scope(request)):
            inbox.threads.setdefault(thread['id'], thread)
            if tracked := thread.get('tracked'):
                inbox.tracked.setdefault(tracked['id'], tracked)
        inbox.remember(storage.recent_posts(account_scope(request)))
        inbox.restored, inbox.storage_error = True, False
    except psycopg.Error:
        inbox.storage_error = True


def save(request, inbox):
    if not storage.enabled() or not inbox.dirty:
        return
    try:
        storage.save_threads(account_scope(request), [inbox.threads[key] for key in inbox.dirty if key in inbox.threads])
        inbox.dirty.clear()
        inbox.storage_error = False
    except psycopg.Error:
        inbox.storage_error = True


def lookup(request, post_id):
    result = request_for(request, f'/tweets/{post_id}?' + urlencode({'tweet.fields': FIELDS, 'expansions': 'author_id'}))
    return result.get('data') or {}, result.get('includes') or {}


def append_authored(inbox, root, message):
    thread = inbox.thread_for('public-' + root['id'], 'public', root, publishedPost=root)
    inbox.add(thread, message)
    return thread


def sync_profile(request, inbox):
    if request.session['provider'] not in ('direct', 'treg'):
        return
    author = request.session['account']['id']
    persistent = storage.enabled()
    start = request.session.get('connectedAt') or now()
    if persistent:
        checkpoint = storage.checkpoint(account_scope(request), start)
    else:
        if inbox.checkpoint is None:
            inbox.checkpoint = {'start': start, 'since': None}
        checkpoint = inbox.checkpoint
    since, start = checkpoint.get('since'), checkpoint['start']
    elapsed = time.time() - datetime.fromisoformat(start.replace('Z', '+00:00')).timestamp()
    if not since and elapsed < 10:
        inbox.source_sync = {'status': 'watching', 'persistent': persistent}
        return
    params = {'max_results': '50', 'exclude': 'retweets', 'tweet.fields': FIELDS, 'expansions': 'referenced_tweets.id'}
    if since:
        params['since_id'] = since
    else:
        params['start_time'] = datetime.fromisoformat(start.replace('Z', '+00:00')).astimezone(UTC).strftime('%Y-%m-%dT%H:%M:%SZ')
    sweep = inbox.sweep if inbox.sweep and inbox.sweep.get('since') == since else {}
    if sweep.get('page'):
        params['pagination_token'] = sweep['page']
    result = request_for(request, f'/users/{author}/tweets?' + urlencode(params))
    if not isinstance(result.get('data'), list) and result.get('meta', {}).get('result_count') != 0:
        raise ApiError('Invalid profile response.')
    posts = []
    newest = sweep.get('newest') or since
    reference = {post['id']: post for post in result.get('includes', {}).get('tweets', []) if is_id(post.get('id'))}
    start_date = datetime.fromisoformat(start.replace('Z', '+00:00'))
    for post in result.get('data') or []:
        post_id = post.get('id')
        if post.get('author_id') != author or not is_id(post_id):
            continue
        if any(ref.get('type') == 'retweeted' for ref in post.get('referenced_tweets', [])):
            continue
        try:
            if since and int(post_id) <= int(since):
                continue
            if not since and datetime.fromisoformat(post['created_at'].replace('Z', '+00:00')) < start_date:
                continue
        except (TypeError, ValueError, KeyError):
            continue
        newest = str(max(int(newest or '0'), int(post_id)))
        root_id = post.get('conversation_id')
        scope = root_id if is_id(root_id) and root_id != post_id else None
        if not post.get('text', '').strip() or (not scope and parent_id(post)):
            continue
        posts.append({**post_message(post), 'postScope': scope, 'parentId': parent_id(post), 'toAuthor': post.get('in_reply_to_user_id')})
    inbox.remember(post for post in posts if not post.get('postScope'))
    inbox.timeline.update({post['id']: post for post in posts})
    inbox.timeline = dict(sorted(inbox.timeline.items(), key=lambda item: int(item[0]))[-50:])
    looked_up = set()
    for post in posts:
        root_id = post.get('postScope')
        if not root_id:
            continue
        root = inbox.root(root_id) or own_root(reference.get(root_id), root_id, author)
        if not root and not reference.get(root_id) and post.get('toAuthor') == author and root_id not in looked_up and len(looked_up) < 5:
            looked_up.add(root_id)
            try:
                recovered, _ = lookup(request, root_id)
                root = own_root(recovered, root_id, author)
            except ApiError:
                pass
        if root:
            append_authored(inbox, root, post)
    if persistent:
        storage.index_posts(account_scope(request), posts)
    page = result.get('meta', {}).get('next_token')
    if page:
        inbox.sweep = {'since': since, 'page': page, 'newest': newest}
    else:
        inbox.sweep = None
        if newest and newest != since:
            if persistent:
                storage.advance(account_scope(request), newest)
            else:
                inbox.checkpoint['since'] = newest
    inbox.source_sync = {'status': 'scanning' if page else 'ready', 'persistent': persistent, 'checkedAt': now()}


def sync_public(request, inbox):
    account = request.session['account']
    author = account['id']
    known = {**inbox.published, **{t['publishedPost']['id']: t['publishedPost'] for t in inbox.threads.values() if t.get('publishedPost')}}
    conversation_posts = {message['id']: t['publishedPost'] for t in inbox.threads.values()
                          if t.get('publishedPost') for message in t['messages']}
    ids = list(dict.fromkeys([*(entry['conversationId'] for entry in inbox.tracked.values()), *known]))
    scopes = [(f"to:{account['username']}", [])]
    scopes.extend((' OR '.join(f'conversation_id:{id}' for id in ids[i:i+10]), ids[i:i+10]) for i in range(0, len(ids), 10))
    inbox.searches = {key: cursor for key, cursor in inbox.searches.items() if key in {scope for scope, _ in scopes}}

    def search(item):
        scope, post_ids = item
        cursor = inbox.searches.get(scope, {})
        query = {'query': f'({scope}) is:reply', 'max_results': '100',
                 'expansions': 'author_id,referenced_tweets.id', 'tweet.fields': FIELDS}
        if cursor.get('since'):
            query['since_id'] = cursor['since']
        if cursor.get('page'):
            query['next_token'] = cursor['page']
        label = 'Replies to your handle' if not post_ids else f"Thread search · {len(post_ids)} {'post' if len(post_ids) == 1 else 'posts'}"
        try:
            result = request_for(request, '/tweets/search/recent?' + urlencode(query))
        except ApiError as error:
            return scope, {'label': label, 'postIds': post_ids, 'ok': False, 'status': error.upstream, 'billing': error.billing}, None, error
        return scope, {'label': label, 'postIds': post_ids, 'ok': True, 'count': len(result.get('data') or [])}, result, None

    with ThreadPoolExecutor(max_workers=min(5, len(scopes))) as pool:
        outcomes = list(pool.map(search, scopes))
    inbox.checks = [check for _, check, _, _ in outcomes]
    good = [(scope, check, result) for scope, check, result, _ in outcomes if result is not None]
    if not good:
        raise outcomes[0][3]
    parents, users = {}, {}
    for _, _, result in good:
        parents.update({post['id']: post for post in result.get('includes', {}).get('tweets', []) if is_id(post.get('id'))})
        users.update({user['id']: user.get('username') for user in result.get('includes', {}).get('users', []) if is_id(user.get('id'))})
    for post_id, post in parents.items():
        if root := own_root(post, post_id, author):
            known.setdefault(post_id, root)
    missing = set()
    for _, check, result in good:
        if check['postIds']:
            continue
        for reply in result.get('data') or []:
            parent = parents.get(parent_id(reply), {})
            root_id = reply.get('conversation_id') or parent.get('conversation_id')
            if is_id(root_id) and root_id not in known and not parents.get(root_id, {}).get('author_id'):
                if reply.get('author_id') != author and (reply.get('in_reply_to_user_id') == author or parent.get('author_id') == author):
                    missing.add(root_id)
    def recover(root_id):
        try:
            post, _ = lookup(request, root_id)
            return root_id, post
        except ApiError:
            return root_id, {}

    if missing:
        with ThreadPoolExecutor(max_workers=5) as pool:
            for root_id, post in pool.map(recover, sorted(missing, key=int)[:8]):
                if post.get('id') == root_id:
                    parents[root_id] = post
                if root := own_root(post, root_id, author):
                    known[root_id] = root
    for scope, check, result in good:
        for post in reversed(result.get('data') or []):
            post_id, writer = post.get('id'), post.get('author_id')
            if not is_id(post_id) or not is_id(writer):
                continue
            parent = parent_id(post)
            original = parents.get(parent, {})
            root_id = post.get('conversation_id') or original.get('conversation_id')
            root = known.get(root_id) or known.get(parent) or conversation_posts.get(parent)
            if not root and is_id(root_id) and root_id == parent and not original.get('author_id') and post.get('in_reply_to_user_id') == author:
                root = post_message({'id': root_id, 'created_at': post.get('created_at')})
            tracked = inbox.tracked.get(parent)
            outgoing = writer == author
            own_comment = original.get('author_id') == author or (not original.get('author_id') and post.get('in_reply_to_user_id') == author)
            if not root and (not is_id(parent) or outgoing or (tracked['authorId'] != writer if tracked else check['postIds'] or not own_comment)):
                continue
            if root:
                thread = inbox.thread_for('public-' + root['id'], 'public', root, publishedPost=root)
                known[root['id']] = root
                conversation_posts[post_id] = root
            else:
                thread_id = tracked['threadId'] if tracked else f'public-{root_id if is_id(root_id) else parent}-{writer}'
                seed = tracked['seed'] if tracked else post_message(original) if original else None
                thread = inbox.thread_for(thread_id, 'public', seed, authorId=writer, handle=users.get(writer))
            inbox.add(thread, {**post_message(post), 'outgoing': outgoing, 'authorId': writer,
                               'handle': users.get(writer) or (tracked or {}).get('handle'), 'parentId': parent})
        cursor, meta = inbox.searches.setdefault(scope, {}), result.get('meta', {})
        cursor['newest'] = cursor.get('newest') or meta.get('newest_id')
        cursor['page'] = meta.get('next_token')
        if not cursor['page']:
            cursor['since'] = cursor.get('newest') or cursor.get('since')
            cursor['newest'] = None


def sync_dms(request, inbox):
    if not inbox.dms:
        return
    author = request.session['account']['id']
    query = {'event_types': 'MessageCreate', 'max_results': '20', 'expansions': 'sender_id',
             'dm_event.fields': 'id,text,sender_id,dm_conversation_id,created_at'}
    result = request_for(request, '/dm_events?' + urlencode(query))
    users = {user['id']: user.get('username') for user in result.get('includes', {}).get('users', [])}
    for event in reversed(result.get('data') or []):
        sender, event_id, conversation = event.get('sender_id'), event.get('id'), event.get('dm_conversation_id', '')
        participants = conversation.split('-')
        if len(participants) != 2 or author not in participants or sender not in participants or sender == author or not is_id(event_id):
            continue
        thread = inbox.thread_for('dm-' + conversation, 'dm', authorId=sender, handle=users.get(sender))
        inbox.add(thread, {'id': event_id, 'text': event.get('text') or '[Attachment]', 'date': event.get('created_at') or now(),
                           'authorId': sender, 'handle': users.get(sender)})


def read_inbox(request):
    inbox = state(request)
    with inbox.lock:
        restore(request, inbox)
        elapsed = time.monotonic() - inbox.last_sync
        if request.GET.get('refresh') == '1' and elapsed >= (10 if request.GET.get('manual') == '1' else 55):
            inbox.last_sync = time.monotonic()
            inbox.issues = []
            for callback, label, field_name in [(sync_public, 'Public replies', 'public_error'), (sync_dms, 'DM inbox', 'dm_error')]:
                try:
                    callback(request, inbox)
                    setattr(inbox, field_name, None)
                except ApiError as error:
                    setattr(inbox, field_name, error.upstream)
                    inbox.issues.append(label + ': ' + str(error))
            try:
                sync_profile(request, inbox)
            except (ApiError, psycopg.Error) as error:
                inbox.source_sync = {'status': 'failed', 'code': getattr(error, 'upstream', None)}
        save(request, inbox)
        threads = sorted(inbox.threads.values(), key=lambda thread: thread['updated'], reverse=True)
        visible = {thread['publishedPost']['id'] for thread in threads if thread.get('publishedPost')}
        return {'threads': threads, 'waiting': [post for post in inbox.published.values() if post['id'] not in visible],
                'tracked': len(inbox.tracked), 'dms': inbox.dms, 'issues': inbox.issues, 'sourceSync': inbox.source_sync,
                'publicError': inbox.public_error, 'dmError': inbox.dm_error, 'replyChecks': inbox.checks,
                'storage': 'unavailable' if inbox.storage_error else 'persistent' if storage.enabled() else 'session'}


def track(request, inbox, value):
    post_id = status_id(value)
    if not post_id:
        raise ApiError('Paste a valid X post or reply link.', 400)
    author = request.session['account']['id']
    if post_id in inbox.tracked:
        return inbox.tracked[post_id]['threadId']
    existing = inbox.threads.get('public-' + post_id)
    if existing and existing.get('publishedPost', {}).get('text'):
        return existing['id']
    known = inbox.root(post_id)
    post, _ = ({**known, 'author_id': author, 'created_at': known['date']}, {}) if known and known.get('text') else lookup(request, post_id)
    if post.get('id') != post_id or post.get('author_id') != author:
        raise ApiError('Use a post or reply published by the connected X account.', 400)
    if root := own_root(post, post_id, author):
        thread = inbox.thread_for('public-' + post_id, 'public', root, publishedPost=root)
        thread['publishedPost'] = root
        thread['messages'] = [root if message['id'] == post_id else message for message in thread['messages']]
        inbox.mark(thread)
        for reply in inbox.timeline.values():
            if reply.get('postScope') == post_id:
                append_authored(inbox, root, reply)
    else:
        parent = parent_id(post)
        if not is_id(parent):
            raise ApiError('The provider did not identify the parent post.', 400)
        original, includes = lookup(request, parent)
        root_id = post.get('conversation_id') or original.get('conversation_id') or original.get('id')
        if not is_id(root_id):
            raise ApiError('X did not return the conversation ID.')
        root = inbox.root(root_id) or own_root(original, root_id, author)
        if not root and original.get('author_id') == author and root_id != parent:
            root = own_root(lookup(request, root_id)[0], root_id, author)
        if root:
            thread = append_authored(inbox, root, {**post_message(post), 'parentId': parent})
        else:
            parent_author = original.get('author_id')
            if not is_id(parent_author) or parent_author == author:
                raise ApiError('Could not identify a supported X thread for this reply.', 400)
            if len(inbox.tracked) >= 30:
                raise ApiError('This local session can track up to 30 comments.', 400)
            handle = next((user.get('username') for user in includes.get('users', []) if user.get('id') == parent_author), None)
            seed, thread_id = post_message(post), 'post-' + post_id
            tracked = {'id': post_id, 'authorId': parent_author, 'handle': handle, 'threadId': thread_id, 'conversationId': root_id, 'seed': seed}
            thread = inbox.thread_for(thread_id, 'public', seed, authorId=parent_author, handle=handle, tracked=tracked)
            inbox.tracked[post_id] = tracked
            inbox.mark(thread)
    inbox.last_sync = float('-inf')
    return thread['id']


def create_draft(request, inbox, thread, target_id):
    target = next((message for message in thread['messages'] if message['id'] == target_id and not message.get('outgoing')), None)
    if not thread.get('publishedPost') or not target:
        raise ApiError('Choose a public comment on one of your posts.', 400)
    post = thread['publishedPost']
    context = 'Original post loaded from Inbox' if post.get('text') else 'Original post text unavailable'
    warnings = []
    if not post.get('text'):
        try:
            recovered = own_root(lookup(request, post['id'])[0], post['id'], request.session['account']['id'])
            if recovered and recovered.get('text'):
                post = recovered
                context = 'Original post loaded from X'
                thread['publishedPost'] = post
                thread['messages'] = [post if message['id'] == post['id'] else message for message in thread['messages']]
                inbox.mark(thread)
        except ApiError:
            warnings.append('The X provider could not load the original post for this draft.')
    parent = next((message for message in thread['messages'] if message['id'] == target.get('parentId')), None)
    profile = [source for source in [*inbox.timeline.values(), *inbox.published.values()] if source.get('postScope') in (None, post['id'])]
    indexed = []
    if storage.enabled():
        try:
            indexed = storage.retrieve(account_scope(request), target, parent, post, keyword_only=not model_provider())
        except psycopg.Error:
            warnings.append('The source index was partly unavailable.')
    result = draft_reply(target, parent, post, profile, indexed)
    result['postContext'] = context
    if warnings:
        result['notice'] = ' '.join(filter(None, (result.get('notice'), *warnings)))
    if result['status'] == 'draft':
        if len(inbox.drafts) >= 30:
            inbox.drafts.pop(next(iter(inbox.drafts)))
        draft_id = str(uuid4())
        inbox.drafts[draft_id] = {'threadId': thread['id'], 'targetId': target_id, 'text': result['text'], 'sources': result['sources']}
        result['id'] = draft_id
    return result


def reply(request, inbox, thread, payload):
    text, target_id, draft_id = payload.get('text'), payload.get('targetId'), payload.get('draftId')
    length = 280 if thread['kind'] == 'public' else 10000
    if not isinstance(text, str) or not 1 <= len(text.strip()) <= length:
        raise ApiError(f'Enter 1 to {length} characters.', 400)
    text = text.strip()
    public = thread['kind'] == 'public'
    if not is_id(target_id) or (not any(m['id'] == target_id and not m.get('outgoing') for m in thread['messages'])
                                if public else target_id != thread.get('targetId')):
        raise ApiError('That message is no longer available. Refresh and select it again.', 409)
    draft = inbox.drafts.get(draft_id) if isinstance(draft_id, str) else None
    if draft_id and (not draft or draft['threadId'] != thread['id'] or draft['targetId'] != target_id):
        raise ApiError('This Agev0 draft is unavailable. Generate a new draft or send a manual reply.', 409)
    if public:
        result = request_for(request, '/tweets', {'text': text, 'reply': {'in_reply_to_tweet_id': target_id}})
    else:
        result = request_for(request, '/dm_conversations/' + quote(thread['id'][3:], safe='') + '/messages', {'text': text})
    sent = (result.get('data') or {}).get('id' if public else 'dm_event_id')
    if not is_id(sent):
        raise ApiError('The provider did not confirm the send. Check X before retrying.')
    message = {'id': sent, 'text': text, 'date': now(), 'parentId': target_id, 'outgoing': True}
    if public:
        message['url'] = status_url(sent)
    if draft:
        message['agev0'] = {'sources': draft['sources'], 'edited': draft['text'] != text}
        inbox.drafts.pop(draft_id)
    inbox.add(thread, message)
    if public and (tracked := thread.get('tracked')) and tracked['id'] in inbox.tracked:
        inbox.tracked.pop(tracked['id'])
        thread['tracked'] = inbox.tracked[sent] = {**tracked, 'id': sent}
        inbox.mark(thread)
    return thread


def register_post(request, post_id, text):
    inbox = state(request)
    with inbox.lock:
        restore(request, inbox)
        post = post_message({'id': post_id, 'text': text})
        inbox.remember([post])
        if storage.enabled():
            thread = inbox.thread_for('public-' + post_id, 'public', post, publishedPost=post)
            inbox.mark(thread)
            save(request, inbox)
        inbox.last_sync = float('-inf')
