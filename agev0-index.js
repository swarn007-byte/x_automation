import { createHash } from 'node:crypto';
import pg from 'pg';
import { searchTerms } from './agev0.js';

const schema = `
  CREATE EXTENSION IF NOT EXISTS vector;
  CREATE TABLE IF NOT EXISTS agev0_sources (
    account_id text NOT NULL,
    id text NOT NULL,
    kind text NOT NULL CHECK (kind IN ('post', 'document')),
    label text NOT NULL,
    link text,
    post_scope text,
    revision text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (account_id, id)
  );
  CREATE TABLE IF NOT EXISTS agev0_chunks (
    account_id text NOT NULL,
    source_id text NOT NULL,
    position integer NOT NULL,
    excerpt text NOT NULL,
    location text,
    terms tsvector NOT NULL,
    embedding vector(384),
    PRIMARY KEY (account_id, source_id, position),
    FOREIGN KEY (account_id, source_id) REFERENCES agev0_sources ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS agev0_terms_idx ON agev0_chunks USING gin (terms);
  CREATE TABLE IF NOT EXISTS agev0_profile_cursors (
    account_id text NOT NULL,
    provider text NOT NULL,
    since_id numeric(20,0) NOT NULL,
    PRIMARY KEY (account_id, provider)
  );
  CREATE TABLE IF NOT EXISTS agev0_profile_checkpoints (
    account_id text PRIMARY KEY,
    started_at timestamptz NOT NULL,
    since_id numeric(20,0)
  );
  CREATE TABLE IF NOT EXISTS agev0_public_inbox (
    account_id text NOT NULL,
    thread_id text NOT NULL,
    updated_at timestamptz NOT NULL,
    thread jsonb NOT NULL,
    PRIMARY KEY (account_id, thread_id)
  );
  CREATE INDEX IF NOT EXISTS agev0_public_inbox_recent_idx ON agev0_public_inbox(account_id, updated_at DESC);
`;

function compareMessages(a, b) {
  return a.date.localeCompare(b.date) || a.id.length - b.id.length || a.id.localeCompare(b.id);
}

function mergePublicThread(previous, current) {
  const items = new Map((previous?.messages || []).map(message => [message.id, message]));
  for (const message of current.messages) items.set(message.id, { ...items.get(message.id), ...message });
  const messages = [...items.values()].sort(compareMessages);
  const inbound = messages.filter(message => !message.outgoing);
  const target = inbound.at(-1);
  const readThrough = [previous?.readThrough, current.readThrough].filter(Boolean).sort(compareMessages).at(-1);
  return {
    ...previous, ...current, messages, readThrough,
    targetId: target?.id, targetDate: target?.date,
    unread: inbound.filter(message => !readThrough || compareMessages(message, readThrough) > 0).length,
    updated: [previous?.updated, current.updated].filter(Boolean).sort().at(-1)
  };
}

const digest = value => createHash('sha256').update(value).digest('hex');
const queryColumns = `s.id, s.kind, s.label, s.link AS url, s.post_scope AS "postScope",
  c.position, c.excerpt, c.location`;
const scopedChunks = `FROM agev0_chunks c JOIN agev0_sources s
  ON s.account_id = c.account_id AND s.id = c.source_id
  WHERE c.account_id = $1 AND (s.post_scope IS NULL OR s.post_scope = $2)`;
const missingVectors = size => Array(size).fill(null);

export function createAgev0Index(connectionString, embeddingUrl) {
  if (!connectionString) return null;
  const pool = new pg.Pool({ connectionString, connectionTimeoutMillis: 3000, statement_timeout: 6000, max: 5 });
  pool.on('error', () => console.warn('Agev0 lost an idle database connection.'));
  let ready;
  const initialize = () => ready ??= pool.query(schema).catch(error => { ready = undefined; throw error; });

  async function embed(strings, prefix) {
    if (!embeddingUrl || !strings.length) return missingVectors(strings.length);
    try {
      const response = await fetch(embeddingUrl, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5000),
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'intfloat/multilingual-e5-small', input: strings.map(text => prefix + ': ' + text) })
      });
      if (!response.ok) return missingVectors(strings.length);
      const { data } = await response.json();
      const vectors = missingVectors(strings.length);
      for (const { index, embedding } of data) {
        if (Number.isInteger(index) && index >= 0 && index < strings.length && Array.isArray(embedding) &&
            embedding.length === 384 && embedding.every(Number.isFinite) && embedding.some(value => value !== 0)) {
          vectors[index] = JSON.stringify(embedding);
        }
      }
      return vectors;
    } catch {
      return missingVectors(strings.length);
    }
  }

  async function write(account, records) {
    if (!records.length) return;
    await initialize();
    const chunks = records.flatMap(source => source.chunks.map((chunk, position) => ({ ...chunk, position, source })));
    const vectors = [];
    for (let start = 0; start < chunks.length; start += 24) {
      vectors.push(...await embed(chunks.slice(start, start + 24).map(chunk => chunk.excerpt), 'passage'));
    }
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [account]);
      const inserted = new Set();
      for (const source of records) {
        const result = await client.query(`
          INSERT INTO agev0_sources (account_id,id,kind,label,link,post_scope,revision,created_at)
          VALUES ($1,$2,$3,$4,$5,$6,$7,COALESCE($8::timestamptz,now()))
          ON CONFLICT (account_id,id) DO NOTHING
        `, [account, source.id, source.kind, source.label, source.url || null, source.postScope || null,
          source.revision, source.date || null]);
        if (result.rowCount) inserted.add(source.id);
      }
      if (records.some(record => record.kind === 'document')) {
        const { rows: [{ count }] } = await client.query(
          "SELECT count(*)::integer AS count FROM agev0_sources WHERE account_id = $1 AND kind = 'document'", [account]);
        if (count > 25) throw Object.assign(Error('Keep up to 25 documents in this source library.'), { status: 422 });
      }
      for (const [i, chunk] of chunks.entries()) {
        if (!inserted.has(chunk.source.id)) {
          if (chunk.source.kind === 'document' && vectors[i]) await client.query(`
            UPDATE agev0_chunks SET embedding = $4::vector
            WHERE account_id=$1 AND source_id=$2 AND position=$3 AND embedding IS NULL`,
          [account, chunk.source.id, chunk.position, vectors[i]]);
          continue;
        }
        await client.query(`
          INSERT INTO agev0_chunks (account_id,source_id,position,excerpt,location,terms,embedding)
          VALUES ($1,$2,$3,$4,$5,to_tsvector('simple',$6),$7::vector)
        `, [account, chunk.source.id, chunk.position, chunk.excerpt, chunk.location || null,
          searchTerms(chunk.excerpt).join(' '), vectors[i]]);
      }
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  return {
    async loadPublicInbox(account) {
      await initialize();
      const { rows } = await pool.query(`
        SELECT thread FROM agev0_public_inbox WHERE account_id=$1
        ORDER BY updated_at DESC,thread_id LIMIT 75
      `, [account]);
      return rows.map(row => row.thread);
    },
    async savePublicInbox(account, threads) {
      await initialize();
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['inbox:' + account]);
        const { rows } = await client.query(`
          SELECT thread_id,thread FROM agev0_public_inbox WHERE account_id=$1 AND thread_id=ANY($2)
        `, [account, threads.map(thread => thread.id)]);
        const previous = new Map(rows.map(row => [row.thread_id, row.thread]));
        for (const thread of threads) {
          const merged = mergePublicThread(previous.get(thread.id), thread);
          await client.query(`
            INSERT INTO agev0_public_inbox(account_id,thread_id,updated_at,thread) VALUES ($1,$2,$3,$4)
            ON CONFLICT (account_id,thread_id) DO UPDATE SET updated_at=EXCLUDED.updated_at,thread=EXCLUDED.thread
          `, [account, merged.id, merged.updated, merged]);
        }
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK').catch(() => {});
        throw error;
      } finally {
        client.release();
      }
    },
    async listDocuments(account) {
      await initialize();
      const { rows } = await pool.query(`
        SELECT s.id,s.label,s.post_scope AS "postScope",count(c.position)::integer AS chunks,
          count(c.embedding)::integer AS vectors
        FROM agev0_sources s JOIN agev0_chunks c ON c.account_id = s.account_id AND c.source_id = s.id
        WHERE s.account_id=$1 AND s.kind='document'
        GROUP BY s.account_id,s.id ORDER BY s.created_at DESC,s.id
      `, [account]);
      return rows;
    },
    async indexDocument(account, { label, chunks, buffer, postScope }) {
      const revision = digest(buffer);
      const id = 'doc-' + digest(revision + ':' + (postScope || ''));
      await write(account, [{ id, revision, kind: 'document', label, chunks, postScope }]);
    },
    async removeDocument(account, id) {
      await initialize();
      const result = await pool.query("DELETE FROM agev0_sources WHERE account_id=$1 AND id=$2 AND kind='document'", [account,id]);
      return result.rowCount > 0;
    },
    async indexPosts(account, posts) {
      await initialize();
      const unique = new Map();
      for (const post of posts) {
        if (!/^\d{1,20}$/.test(post.id) || !post.text?.trim()) continue;
        const id = 'post-' + post.id;
        if (!unique.has(id)) unique.set(id, {
          id, revision: digest(post.postScope ? post.postScope + ':' + post.text : post.text),
          kind: 'post', label: post.postScope ? 'X profile reply' : 'X profile post',
          postScope: post.postScope, date: Number.isFinite(Date.parse(post.date)) ? new Date(post.date).toISOString() : null,
          url: 'https://x.com/i/status/' + post.id, chunks: [{ excerpt: post.text.slice(0, 1250) }]
        });
      }
      if (!unique.size) return;
      const existing = await pool.query(`
        SELECT id FROM agev0_sources WHERE account_id=$1 AND id=ANY($2)`, [account, [...unique.keys()]]);
      for (const { id } of existing.rows) unique.delete(id);
      await write(account, [...unique.values()]);
    },
    async profileCheckpoint(account, connectedAt) {
      await initialize();
      const read = () => pool.query(
        'SELECT started_at, since_id::text FROM agev0_profile_checkpoints WHERE account_id=$1', [account]);
      let { rows } = await read();
      if (!rows.length) {
        await pool.query(`
          INSERT INTO agev0_profile_checkpoints (account_id,started_at,since_id)
          SELECT $1,$2,max(since_id) FROM agev0_profile_cursors WHERE account_id=$1
          ON CONFLICT (account_id) DO NOTHING
        `, [account, connectedAt]);
        ({ rows } = await read());
      }
      return { start: rows[0].started_at.toISOString(), since: rows[0].since_id || undefined };
    },
    async advanceProfileCursor(account, id) {
      await initialize();
      await pool.query(`
        UPDATE agev0_profile_checkpoints SET since_id=GREATEST(since_id,$2::numeric)
        WHERE account_id=$1
      `, [account, id]);
    },
    async recentProfilePosts(account) {
      await initialize();
      const { rows } = await pool.query(`
        SELECT substring(s.id FROM 6) AS id, c.excerpt AS text, s.link AS url, s.created_at AS date
        FROM agev0_sources s JOIN agev0_chunks c ON c.account_id=s.account_id AND c.source_id=s.id
        WHERE s.account_id=$1 AND s.kind='post' AND s.post_scope IS NULL
        ORDER BY length(s.id) DESC,s.id DESC LIMIT 10
      `, [account]);
      return rows.map(row => ({ ...row, date: row.date.toISOString(), outgoing: true }));
    },
    async retrieve(account, { comment, parent, post }, { keywordOnly = false } = {}) {
      await initialize();
      const core = searchTerms(comment.text);
      if (!core.length) return [];
      const context = searchTerms(parent?.text || '').slice(0, 6);
      const query = [...new Set([...core, ...context])].slice(0, 24).join(' | ');
      const [keyword, [vector]] = await Promise.all([
        pool.query(`
          SELECT ${queryColumns}, ts_rank(c.terms, to_tsquery('simple',$3)) AS rank
          ${scopedChunks} AND c.terms @@ to_tsquery('simple',$3)
          ORDER BY rank DESC, s.id, c.position LIMIT 15
        `, [account, post.id, query]),
        keywordOnly ? [null] : embed([`${comment.text.slice(0,500)}\n${parent?.text.slice(0,250) || ''}\n${post.text.slice(0,280)}`], 'query')
      ]);
      const semantic = vector ? await pool.query(`
        SELECT ${queryColumns} ${scopedChunks} AND c.embedding IS NOT NULL
        ORDER BY c.embedding <=> $3::vector, s.id, c.position LIMIT 15
      `, [account, post.id, vector]) : { rows: [] };
      const fused = new Map();
      for (const [channel, rows] of [['keyword', keyword.rows], ['semantic', semantic.rows]]) {
        rows.forEach((row, position) => {
          const key = row.id + ':' + row.position;
          const item = fused.get(key) || { ...row, score: 0, channels: [] };
          item.score += 1 / (60 + position + 1);
          item.channels.push(channel);
          fused.set(key, item);
        });
      }
      const topic = new Set(searchTerms(post.text));
      return [...fused.values()].filter(source => {
        const terms = new Set(searchTerms(source.excerpt));
        const overlap = core.filter(term => terms.has(term)).length;
        if (source.kind === 'post' && !source.postScope && source.id !== 'post-' + post.id &&
            [...topic].filter(term => terms.has(term)).length < Math.min(topic.size, 2)) return false;
        const contextMatch = core.length <= 4 && overlap > 0 &&
          context.some(term => !core.includes(term) && terms.has(term));
        return overlap >= Math.min(core.length, 2) || contextMatch ||
          (!keywordOnly && source.channels.includes('semantic'));
      }).sort((a,b) => (b.score + Number(b.postScope === post.id) * .02) -
                       (a.score + Number(a.postScope === post.id) * .02)).slice(0, 5);
    },
    close: () => pool.end()
  };
}
