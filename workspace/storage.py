"""Account-scoped PostgreSQL storage compatible with the previous backend's tables."""
import hashlib
import json
from math import isfinite
from pathlib import Path
from threading import Lock

import psycopg
from psycopg.rows import dict_row
from psycopg.types.json import Jsonb

from .drafting import terms
from .http import ApiError
from .providers import env, fetch, is_id, json_body, status_url

_schema_ready = set()
_schema_lock = Lock()


def enabled():
    return bool(env('AGEV0_DATABASE_URL'))


def connect():
    url = env('AGEV0_DATABASE_URL')
    connection = psycopg.connect(url, row_factory=dict_row, connect_timeout=3, options='-c statement_timeout=6000')
    try:
        with _schema_lock:
            if url not in _schema_ready:
                connection.execute(Path(__file__).with_name('schema.sql').read_text())
                connection.commit()
                _schema_ready.add(url)
    except Exception:
        connection.close()
        raise
    return connection


def embed(excerpts, prefix):
    endpoint = env('AGEV0_EMBED_URL')
    vectors = [None] * len(excerpts)
    if not endpoint or not excerpts:
        return vectors
    try:
        response = fetch('POST', endpoint, timeout=5, json={
            'model': 'intfloat/multilingual-e5-small', 'input': [f'{prefix}: {text}' for text in excerpts],
        })
        if not 200 <= response.status_code < 300:
            return vectors
        for item in json_body(response).get('data', []):
            i, vector = item.get('index'), item.get('embedding')
            if type(i) is int and 0 <= i < len(vectors) and isinstance(vector, list) and len(vector) == 384:
                if all(isinstance(v, (int, float)) and isfinite(v) for v in vector) and any(vector):
                    vectors[i] = json.dumps(vector)
    except (ApiError, AttributeError, TypeError, ValueError):
        pass
    return vectors


def digest(data):
    return hashlib.sha256(data).hexdigest()


def write_sources(account, records):
    if not records:
        return
    chunks = [(source, i, chunk) for source in records for i, chunk in enumerate(source['chunks'])]
    vectors = []
    for start in range(0, len(chunks), 24):
        vectors.extend(embed([chunk['excerpt'] for _, _, chunk in chunks[start:start+24]], 'passage'))
    with connect() as conn:
        conn.execute('SELECT pg_advisory_xact_lock(hashtext(%s))', (account,))
        inserted = set()
        for source in records:
            row = conn.execute('''
                INSERT INTO agev0_sources (account_id,id,kind,label,link,post_scope,revision,created_at)
                VALUES (%s,%s,%s,%s,%s,%s,%s,COALESCE(%s::timestamptz,now()))
                ON CONFLICT (account_id,id) DO NOTHING
            ''', (account, source['id'], source['kind'], source['label'], source.get('url'),
                  source.get('scope'), source['revision'], source.get('date')))
            if row.rowcount:
                inserted.add(source['id'])
        if any(source['kind'] == 'document' for source in records):
            count = conn.execute("SELECT count(*) AS n FROM agev0_sources WHERE account_id=%s AND kind='document'", (account,)).fetchone()['n']
            if count > 25:
                raise ApiError('Keep up to 25 documents in this source library.', 422)
        for (source, position, chunk), vector in zip(chunks, vectors):
            if source['id'] in inserted:
                conn.execute('''
                    INSERT INTO agev0_chunks (account_id,source_id,position,excerpt,location,terms,embedding)
                    VALUES (%s,%s,%s,%s,%s,to_tsvector('simple',%s),%s::vector)
                ''', (account, source['id'], position, chunk['excerpt'], chunk.get('location'),
                      ' '.join(sorted(terms(chunk['excerpt']))), vector))
            elif vector and source['kind'] == 'document':
                conn.execute('''
                    UPDATE agev0_chunks SET embedding=%s::vector
                    WHERE account_id=%s AND source_id=%s AND position=%s AND embedding IS NULL
                ''', (vector, account, source['id'], position))


def index_document(account, name, data, scope, chunks):
    revision = digest(data)
    source_id = 'doc-' + digest(f'{revision}:{scope or ""}'.encode())
    write_sources(account, [{'id': source_id, 'revision': revision, 'kind': 'document',
                             'label': name, 'chunks': chunks, 'scope': scope}])


def documents(account):
    with connect() as conn:
        return conn.execute('''
            SELECT s.id,s.label,s.post_scope AS "postScope",count(c.position)::integer AS chunks,
                   count(c.embedding)::integer AS vectors
            FROM agev0_sources s JOIN agev0_chunks c ON c.account_id=s.account_id AND c.source_id=s.id
            WHERE s.account_id=%s AND s.kind='document'
            GROUP BY s.account_id,s.id ORDER BY s.created_at DESC,s.id
        ''', (account,)).fetchall()


def remove_document(account, source_id):
    with connect() as conn:
        return bool(conn.execute("DELETE FROM agev0_sources WHERE account_id=%s AND id=%s AND kind='document'",
                                 (account, source_id)).rowcount)


def index_posts(account, posts):
    records = {}
    for post in posts:
        if not is_id(post.get('id')) or not post.get('text', '').strip():
            continue
        scope = post.get('postScope')
        source_id = 'post-' + post['id']
        records.setdefault(source_id, {
            'id': source_id, 'revision': digest(((scope + ':' if scope else '') + post['text']).encode()),
            'kind': 'post', 'label': 'X profile reply' if scope else 'X profile post',
            'scope': scope, 'date': post.get('date'), 'url': status_url(post['id']),
            'chunks': [{'excerpt': post['text'][:1250]}],
        })
    if not records:
        return
    with connect() as conn:
        rows = conn.execute('SELECT id FROM agev0_sources WHERE account_id=%s AND id=ANY(%s)', (account, list(records))).fetchall()
        for row in rows:
            records.pop(row['id'], None)
    write_sources(account, list(records.values()))


def checkpoint(account, started_at):
    with connect() as conn:
        row = conn.execute('SELECT started_at,since_id::text FROM agev0_profile_checkpoints WHERE account_id=%s',
                           (account,)).fetchone()
        if row is None:
            conn.execute('''
                INSERT INTO agev0_profile_checkpoints (account_id,started_at,since_id)
                SELECT %s,%s,max(since_id) FROM agev0_profile_cursors WHERE account_id=%s
                ON CONFLICT (account_id) DO NOTHING
            ''', (account, started_at, account))
            row = conn.execute('SELECT started_at,since_id::text FROM agev0_profile_checkpoints WHERE account_id=%s',
                               (account,)).fetchone()
        return {'start': row['started_at'].isoformat(), 'since': row['since_id']}


def advance(account, cursor):
    with connect() as conn:
        conn.execute('UPDATE agev0_profile_checkpoints SET since_id=greatest(since_id,%s::numeric) WHERE account_id=%s',
                     (cursor, account))


def recent_posts(account):
    with connect() as conn:
        rows = conn.execute('''
            SELECT substring(s.id FROM 6) AS id,c.excerpt AS text,s.link AS url,s.created_at AS date
            FROM agev0_sources s JOIN agev0_chunks c ON c.account_id=s.account_id AND c.source_id=s.id
            WHERE s.account_id=%s AND s.kind='post' AND s.post_scope IS NULL
            ORDER BY length(s.id) DESC,s.id DESC LIMIT 10
        ''', (account,)).fetchall()
    return [{**row, 'date': row['date'].isoformat(), 'outgoing': True} for row in rows]


def load_threads(account):
    with connect() as conn:
        rows = conn.execute('SELECT thread FROM agev0_public_inbox WHERE account_id=%s ORDER BY updated_at DESC,thread_id LIMIT 75',
                            (account,)).fetchall()
    return [row['thread'] for row in rows]


def message_order(message):
    return message['date'], len(message['id']), message['id']


def merge_thread(previous, thread):
    merged = {**previous, **thread}
    items = {message['id']: message for message in previous.get('messages', [])}
    for item in thread['messages']:
        items[item['id']] = {**items.get(item['id'], {}), **item}
    merged['messages'] = sorted(items.values(), key=message_order)
    inbound = [message for message in merged['messages'] if not message.get('outgoing')]
    read = max(filter(None, (previous.get('readThrough'), thread.get('readThrough'))), key=message_order, default=None)
    if inbound:
        merged.update(targetId=inbound[-1]['id'], targetDate=inbound[-1]['date'])
    merged.update(unread=sum(not read or message_order(message) > message_order(read) for message in inbound),
                  readThrough=read, updated=max(previous.get('updated', ''), thread['updated']))
    return merged


def save_threads(account, threads):
    if not threads:
        return
    with connect() as conn:
        conn.execute('SELECT pg_advisory_xact_lock(hashtext(%s))', ('inbox:' + account,))
        rows = conn.execute('SELECT thread_id,thread FROM agev0_public_inbox WHERE account_id=%s AND thread_id=ANY(%s)',
                            (account, [thread['id'] for thread in threads])).fetchall()
        previous = {row['thread_id']: row['thread'] for row in rows}
        for thread in threads:
            merged = merge_thread(previous.get(thread['id'], {}), thread)
            conn.execute('''
                INSERT INTO agev0_public_inbox(account_id,thread_id,updated_at,thread) VALUES (%s,%s,%s,%s)
                ON CONFLICT (account_id,thread_id) DO UPDATE SET updated_at=EXCLUDED.updated_at, thread=EXCLUDED.thread
            ''', (account, merged['id'], merged['updated'], Jsonb(merged)))


def retrieve(account, comment, parent, post, keyword_only=False):
    core = terms(comment.get('text'))
    if not core:
        return []
    query = ' | '.join(dict.fromkeys([*sorted(core), *sorted(terms((parent or {}).get('text')))[:6]]))
    vector = None if keyword_only else embed([f"{comment['text'][:500]}\n{(parent or {}).get('text', '')[:250]}\n{post.get('text', '')[:280]}"], 'query')[0]
    columns = 's.id,s.kind,s.label,s.link AS url,s.post_scope AS "postScope",c.position,c.excerpt,c.location'
    scope = '''FROM agev0_chunks c JOIN agev0_sources s ON c.account_id=s.account_id AND c.source_id=s.id
        WHERE c.account_id=%s AND (s.post_scope IS NULL OR s.post_scope=%s)'''
    with connect() as conn:
        keyword = conn.execute(f"""SELECT {columns},ts_rank(c.terms,to_tsquery('simple',%s)) AS rank {scope}
            AND c.terms @@ to_tsquery('simple',%s) ORDER BY rank DESC,s.id,c.position LIMIT 15""",
            (query, account, post['id'], query)).fetchall()
        semantic = conn.execute(f'''SELECT {columns} {scope} AND c.embedding IS NOT NULL
            ORDER BY c.embedding <=> %s::vector,s.id,c.position LIMIT 15''', (account, post['id'], vector)).fetchall() if vector else []
    fused = {}
    for channel, rows in [('keyword', keyword), ('semantic', semantic)]:
        for rank, row in enumerate(rows, 1):
            hit = fused.setdefault((row['id'], row['position']), {**row, 'score': 0, 'channels': []})
            hit['score'] += 1 / (60 + rank)
            hit['channels'].append(channel)
    topic = terms(post.get('text'))
    matches = []
    for hit in fused.values():
        words = terms(hit['excerpt'])
        if hit['kind'] == 'post' and not hit['postScope'] and hit['id'] != 'post-' + post['id']:
            if len(words & topic) < min(len(topic), 2):
                continue
        if core & words or 'semantic' in hit['channels']:
            matches.append(hit)
    return sorted(matches, key=lambda row: -(row['score'] + .02 * (row['postScope'] == post['id'])))[:5]
