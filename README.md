# Polluxa X prototype

A standalone prototype for connecting an X account, finding recent posts, and publishing a user-approved reply from the result list.

## Connect a real X account

Requires Node.js 22+. Run `npm ci` to install dependencies.

1. Create an X Developer App with OAuth 2.0 User Authentication and Read and Write permissions. Register `http://localhost:3000/auth/x/callback` as the callback URL. Keep the browser origin and redirect URI consistent.
2. Copy `.env.example` to `.env`. Set the X OAuth 2.0 Client ID, and the Client Secret for a confidential app. Set a random `SESSION_SECRET`, for example with `openssl rand -hex 32`.
3. Run `npm start`, open http://localhost:3000, choose **Connect X**, and authorize the test account. The app uses OAuth 2.0 with PKCE. Token access stays in the server session, which is in memory for this local prototype. Reconnect after expiration or restart.
4. Search using a keyword or X query. The backend fetches one page of up to 10 posts from the last seven days.
5. Open **Reply**, enter the text, and click **Publish on X**. For a live test, use a post whose author has explicitly mentioned your connected account and requested a response. X enforces final eligibility and may reject replies based on account permissions or platform rules.

The live path requires X API access and available credits. The app binds to loopback by default. The prototype has no automated reply sender. A reply is published only from the composer on explicit submission.

[X search reference](https://docs.x.com/x-api/posts/search-recent-posts) · [X reply restrictions](https://docs.x.com/x-api/posts/manage-tweets/integrate#post-creation-restrictions-self-serve)
