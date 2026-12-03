# Polluxa X Workspace

A local Django app for publishing X posts, keeping public replies together in Inbox, and drafting replies with Agev0. The browser interface uses HTML, CSS, and JavaScript. The Agev0 demo runs with sample data and needs no provider credentials.

## Run locally

Use Python 3.12 or newer. If you already have a working `.env`, Django reads it from the repository root.

```sh
python3 -m venv .venv
source .venv/bin/activate
python -m pip install -r requirements.txt
```

For a new setup, create the file and generate a session secret:

```sh
cp -n .env.example .env
openssl rand -hex 32
```

Set `SESSION_SECRET` in `.env` to the generated value. Start the app and open [http://localhost:3000](http://localhost:3000).

```sh
python manage.py runserver 127.0.0.1:3000
```

Use the browser origin from `X_REDIRECT_URI`. If you change the bind port, update `PORT`, the callback URI, and the run command together. Reconnect your account after a server restart. The app is designed to run locally with one Django process.

## Connect X

| Connection | Setup |
| --- | --- |
| Official X API | Set `X_CLIENT_ID` and the client's `X_CLIENT_SECRET` if applicable. Register `http://localhost:3000/auth/x/callback` in the X Developer App. Enable read and write, plus DMs if needed. Choose **Connect with X**. |
| Treg | Authorize X in [Treg Connections](https://treg.to/app#connections). Set `TREG_TOKEN`. For a personal token used in a team, set `TREG_ORG` to the team slug. Choose **Use Treg connection** and confirm the handle. |
| TwitterAPI.io | Set `TWITTERAPI_KEY`, `TWITTERAPI_HANDLE`, `TWITTERAPI_LOGIN_COOKIES`, and `TWITTERAPI_PROXY` for an account you control. Choose **Use TwitterAPI.io** for public search, publishing, and replies. |

Use **Create post** to publish text, hashtags, and up to four JPEG, PNG, or WebP images of up to 5 MB each. Media upload requires the provider and account to allow it. Direct X users may need to reconnect to grant `media.write`.

With **Inbox** open, choose a post to see replies in one thread. Select **Reply** on a comment to target that exact comment. Use **Open in Inbox** to look up a specific X post or reply by link, or **Refresh replies** to check immediately. The visible tab also checks roughly once a minute. Provider permissions, search coverage, and credits determine which posts and replies can be fetched. The DM inbox is opt-in and requires Official X or Treg with the necessary access.

## SocialBot

Open **SocialBot** to search up to 25 recent posts and reuse one reply across a reviewed selection. Mentions of the connected account and quotes of its posts are signals that SocialBot can try the X API. Select **Review replies** before sending. X determines which replies it accepts. Use **Copy & open on X** to handle a post individually. SocialBot does not automatically retry an unconfirmed send.

## Agev0 drafts

Open **Agev0 demo** or [`/agev0.html`](http://localhost:3000/agev0.html) to try retrieval, draft review, and simulated sends. In a live Inbox thread, click **Draft with Agev0** beside a comment to see the retrieved excerpts and draft status. Agev0 uses the original post, parent reply when available, and matching sources from the connected account. **Send on X** publishes the reviewed reply.

Set `GROQ_API_KEY` for Groq. The default model is `llama-3.3-70b-versatile` and `AGEV0_GROQ_MODEL` overrides it. To use Grok, leave the Groq key unset and set `AGEV0_XAI_API_KEY` with an optional `AGEV0_XAI_MODEL`. A configured model receives the comment, its thread context, and the selected excerpts.

## PostgreSQL and pgvector

Set `AGEV0_DATABASE_URL` to a PostgreSQL database with pgvector to persist the source library, sync checkpoint, and public Inbox history per connected X account. Reuse your existing database URL when upgrading from Express. Django uses the existing Agev0 schema and initializes missing tables on first use. Session credentials and DM history stay in memory.

For a new local database, you can run PostgreSQL with Docker:

```sh
agev0_db_password="$(openssl rand -hex 24)"
docker run -d --name agev0-postgres -p 127.0.0.1:5543:5432 \
  -v agev0-postgres:/var/lib/postgresql/data \
  -e POSTGRES_USER=agev0 -e POSTGRES_DB=agev0 \
  -e POSTGRES_PASSWORD="$agev0_db_password" pgvector/pgvector:pg17
export AGEV0_DATABASE_URL="postgresql://agev0:$agev0_db_password@127.0.0.1:5543/agev0"
```

You can also store the URL in the local `.env`. If the database already exists, the extension must be installed and the configured role must have access to the schema. The Django prototype also runs with session-only Inbox history when the database URL is empty.

- **Add Docs** accepts text-based PDF, DOCX, and UTF-8 TXT files up to 5 MB. A live document can be scoped to one X post ID. Demo documents use a separate library scoped to the browser session.
- The first connection for an account with no checkpoint starts from its connection time. Later connections use its stored checkpoint. Qualifying new X posts and authored replies are added by post ID, and existing indexed sources are retained. A reply written by the connected account is scoped to its conversation.
- Keyword retrieval works with PostgreSQL alone. Set `AGEV0_EMBED_URL` to an OpenAI-compatible embedding endpoint serving `intfloat/multilingual-e5-small` (384 dimensions) for hybrid keyword and vector retrieval.

## Verify the app

```sh
SESSION_SECRET=local-check python manage.py check
SESSION_SECRET=local-check python manage.py test workspace
```

The tests cover the Django API with simulated provider responses. Live API access depends on the account and configured providers.

## Repository map

| Path | Purpose |
| --- | --- |
| [`manage.py`](manage.py) | Django command-line entry point. |
| [`requirements.txt`](requirements.txt) | Python runtime dependencies. |
| [`.env.example`](.env.example) | Local configuration template. |
| [`.gitignore`](.gitignore) | Excludes local secrets, environments, and generated files. |
| [`polluxa/`](polluxa/README.md) | Django configuration, routing, and WSGI. |
| [`workspace/`](workspace/README.md) | Providers, Inbox, draft generation, documents, storage, and tests. |
| [`public/`](public/README.md) | Browser pages, styles, and scripts. |
