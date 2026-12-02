# Polluxa X prototype

A standalone prototype for connecting an X account, finding recent posts, and publishing a user-approved reply from the result list.

The connection screen shows both providers. Add either or both sets of credentials to the same local `.env`. Disconnect in the app to switch providers.

## Use Treg starter credit

1. Sign up at [Treg](https://treg.to/tools/x), verify your account, and check that starter credit is available. Treg advertises $1 for eligible new verified accounts without a card. Choose its hosted OAuth connection in [Connections](https://treg.to/app#connections) and authorize X.
2. In your local `.env`, set `TREG_TOKEN` to your server-side Treg API token, and keep your existing `SESSION_SECRET`. If using a personal token with a team, also set `TREG_ORG` to the team slug. Keep one intended X connection in the configured workspace for this prototype.
3. Run `npm ci` if dependencies are missing, then `npm start`. Open the same origin as `X_REDIRECT_URI` and select **Use Treg connection**. Confirm your handle before searching or publishing. Use **Authorize X in Treg** if you still need to complete consent.
4. Treg meters live requests against its own balance. This local integration uses the pre-authorized workspace account. To revoke Treg's X authorization, disconnect it in Treg's Connections page.

[Treg REST API](https://treg.to/docs) · [Treg hosted X OAuth and billing](https://treg.to/tools/x)

## Connect a real X account

Requires Node.js 22.13 or newer. Run `npm ci` to install dependencies.

1. Create an X Developer App with OAuth 2.0 User Authentication and Read and Write permissions. Register `http://localhost:3000/auth/x/callback` as the callback URL. Keep the browser origin and redirect URI consistent.
2. Copy `.env.example` to `.env`. Set the X OAuth 2.0 Client ID, and the Client Secret for a confidential app. Set a random `SESSION_SECRET`, for example with `openssl rand -hex 32`.
3. Run `npm start`, open http://localhost:3000, choose **Connect with X**, and authorize the test account. The app uses OAuth 2.0 with PKCE. Token access stays in the server session, which is in memory for this local prototype. Reconnect after expiration or restart.
4. Search using a keyword or X query. The backend fetches one page of up to 10 posts from the last seven days.
5. Open **Reply**, enter the text, and click **Publish on X**. For a live test, use a post whose author has explicitly mentioned your connected account and requested a response. X enforces final eligibility and may reject replies based on account permissions or platform rules.

The live path requires X API access and available credits. The app binds to loopback by default. The prototype has no automated reply sender. A reply is published only from the composer on explicit submission.

[X search reference](https://docs.x.com/x-api/posts/search-recent-posts) · [X reply restrictions](https://docs.x.com/x-api/posts/manage-tweets/integrate#post-creation-restrictions-self-serve)

## Inbox and notifications

1. Post a comment from the same X account connected to Polluxa. The open Polluxa tab automatically looks for recent inbound replies to that account and checks they target one of its posts or comments.
2. Click the notification or open **Inbox** when someone responds. To bring one of your existing X posts or replies into Inbox, paste its link under **Open an X post or reply** and choose **Open in Inbox**. This looks up the selected post for the Inbox without importing your older timeline into Agev0’s source index.
3. Click **Enable DM inbox** to also check recent incoming one-to-one X messages. A DM can arrive from someone outside a tracked post. Existing recent DMs can appear on the first sync.
4. Click a notification or inbox row to open the chat. **Follow** sends a follow request for that author. **Send on X** sends a public reply to the latest message or a DM to the same conversation. X can still reject a public reply or follow based on its rules.

The inbox runs in the open Polluxa tab and checks roughly every 60 seconds when the tab is visible. It uses recent-search results and the latest DM events. No background notification runs when the site is closed. Tracking and conversation history are stored in memory for the current session; disconnecting or restarting clears them. Incoming DMs are not fetched until enabled. API reads may consume provider credits.

Reconnect a direct X account to authorize the added DM and follow scopes. Enable Read, Write and Direct Messages in the X app settings when needed. Treg DM and follow actions depend on the scopes and endpoints available to the connected Treg account.

## Use TwitterAPI.io for public posts and replies

Set `TWITTERAPI_KEY`, `TWITTERAPI_HANDLE`, `TWITTERAPI_LOGIN_COOKIES`, and `TWITTERAPI_PROXY` in the ignored local `.env`, then restart and choose **Use TwitterAPI.io**. Use the vendor's documented posting session for an X account you control. The displayed handle comes from local configuration, so confirm the session belongs to that handle before sending. Polluxa sends the posting session and proxy only to TwitterAPI.io when you click **Publish on X**. Keep these credentials private and run this integration on loopback.

Search returns up to 10 items from the provider's first page. This provider supports public search, posting, and public Inbox conversations. Use Official X API or Treg for DMs and Follow. Live posting depends on the provider, session, credits, and X accepting the reply. Follow the applicable [X automation rules](https://help.x.com/en/rules-and-policies/x-automation).

[TwitterAPI.io search docs](https://docs.twitterapi.io/api-reference/endpoint/tweet_advanced_search) · [TwitterAPI.io public reply docs](https://docs.twitterapi.io/api-reference/endpoint/create_tweet_v2)

## Publish a post and reply from Inbox

- After connecting, select **Create post**. Write the post, add hashtags (for example `#SingaporeEvents`), and optionally attach up to four JPEG, PNG or WebP images (5 MB each). Choose **Publish post** to post from the selected account. The composer links to the published post on success.
- Direct X users need to reconnect to authorize `media.write`. With Treg, the connected X account must grant access to media uploads. With TwitterAPI.io, the posting session and credits must cover media uploads and posting.
- After publishing, select **Open Inbox** to see the post under **Waiting for reply**. Keep Polluxa open to check for replies automatically. Each of your posts has one Inbox thread with the replies your provider can access, including replies between commenters. Select **Reply** below a comment to respond to that exact comment on X. Protected replies may be unavailable to the connected account or the provider’s search. Likes and reposts have no reply target.
- TwitterAPI.io now also supports public conversations in Inbox. DM and Follow actions remain available through Official X API or Treg. Conversation data still follows the local session lifetime.

## Agev0 reply drafts

Open **Agev0 demo** from the top bar or go to `/agev0.html`. The demo uses a small sample profile and runs the same retrieval code as the Inbox. It quotes its matched source, supports editing and simulated sends, and flags questions it cannot answer. It requires neither X credentials nor a model key.

For live drafts, set `GROQ_API_KEY` in the ignored local `.env` and restart. Groq uses `llama-3.3-70b-versatile` by default, with an optional `AGEV0_GROQ_MODEL` override. If Groq is unset, Agev0 can use Grok via `AGEV0_XAI_API_KEY` and optional `AGEV0_XAI_MODEL`. Click **Draft with Agev0** below a comment to send that public comment, its immediate parent, and selected source excerpts to the configured model for drafting. Only an explicit **Send on X** publishes. Source excerpts and any edit are visible on the sent reply for the current session.

Agev0 searches the current post and other posts available to the session. With Grok configured, it also tries to fetch up to 50 recent posts through Official X API or Treg. If the provider cannot serve those posts or you use TwitterAPI.io, it uses session posts. Profile posts are filtered by topic before ranking excerpts. Questions with insufficient evidence or a failed model request remain available for a manual reply.

### Add Docs and persistent indexing

Use PostgreSQL 17 with pgvector. One way to start a local database is:

```sh
agev0_db_password="$(openssl rand -hex 24)"
docker run -d --name agev0-postgres -p 127.0.0.1:5543:5432 \
  -v agev0-postgres:/var/lib/postgresql/data \
  -e POSTGRES_USER=agev0 -e POSTGRES_DB=agev0 \
  -e POSTGRES_PASSWORD="$agev0_db_password" pgvector/pgvector:pg17
export AGEV0_DATABASE_URL="postgresql://agev0:$agev0_db_password@127.0.0.1:5543/agev0"
npm ci && npm start
```

Use the same URL in your ignored local `.env` if you want to start from a different shell. Restart the existing container with `docker start agev0-postgres`. The named volume retains the index. Agev0 initializes its tables and the vector extension on the first index request. For an existing database, configure its URL and have pgvector enabled.

- Open **Add Docs** from the connected workspace or the local Agev0 demo. Upload a text-based PDF, DOCX, or UTF-8 TXT up to 5 MB. PDF excerpts keep page references, and DOCX and TXT preserve detected headings. The index stores extracted text and source labels for citations. **Remove** deletes that document’s indexed text.
- A connected X account retains its library after restarting the app and reconnecting the same account. The demo library is separate and tied to its browser session. Try a TXT containing `Travel reimbursement is capped at 500 rupees.`, then draft a reply to the demo’s travel reimbursement question.
- With PostgreSQL configured, Polluxa also saves public Inbox threads and restores them for the same X account, including when a provider request fails. Inbox history is stored separately from Agev0’s source index. DM history stays in the current session.
- An optional X post ID restricts a live uploaded document to that post’s thread. With Official X API or Treg, Polluxa checks for newly authored posts and replies about once a minute while the tab is visible. The first connection starts a checkpoint at connection time. Later connections resume the handle’s saved checkpoint. Existing chunks remain in PostgreSQL, and the sync adds only new post IDs. New root posts appear in Inbox even before they have replies. Authored replies are evidence scoped to their original conversation.
- Incoming comments appear in Inbox as the provider returns them. Use **Draft with Agev0** to run retrieval for a specific comment, then review the response before sending.
- With a database configured, keyword retrieval works without extra services. For hybrid retrieval, set `AGEV0_EMBED_URL` to an OpenAI-compatible embeddings endpoint serving `intfloat/multilingual-e5-small` (384 dimensions). Agev0 sends passages and contextual queries to that endpoint. It combines keyword and pgvector results before selecting evidence. Upload a previously indexed document again to add its missing embeddings. If the endpoint is unavailable, documents remain searchable by keyword.
- Live model drafting uses the selected excerpts as model input. The demo drafts from its retrieved excerpts locally. Both flows let the user review and edit before a send.
