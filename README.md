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

Requires Node.js 22+. Run `npm ci` to install dependencies.

1. Create an X Developer App with OAuth 2.0 User Authentication and Read and Write permissions. Register `http://localhost:3000/auth/x/callback` as the callback URL. Keep the browser origin and redirect URI consistent.
2. Copy `.env.example` to `.env`. Set the X OAuth 2.0 Client ID, and the Client Secret for a confidential app. Set a random `SESSION_SECRET`, for example with `openssl rand -hex 32`.
3. Run `npm start`, open http://localhost:3000, choose **Connect with X**, and authorize the test account. The app uses OAuth 2.0 with PKCE. Token access stays in the server session, which is in memory for this local prototype. Reconnect after expiration or restart.
4. Search using a keyword or X query. The backend fetches one page of up to 10 posts from the last seven days.
5. Open **Reply**, enter the text, and click **Publish on X**. For a live test, use a post whose author has explicitly mentioned your connected account and requested a response. X enforces final eligibility and may reject replies based on account permissions or platform rules.

The live path requires X API access and available credits. The app binds to loopback by default. The prototype has no automated reply sender. A reply is published only from the composer on explicit submission.

[X search reference](https://docs.x.com/x-api/posts/search-recent-posts) · [X reply restrictions](https://docs.x.com/x-api/posts/manage-tweets/integrate#post-creation-restrictions-self-serve)
