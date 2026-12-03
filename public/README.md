# Browser interface

Django serves these pages and root-level browser assets. They call the same-origin API without a separate frontend build.

| File | Responsibility |
| --- | --- |
| `index.html` | Main X connection, search, publishing, and Inbox page. |
| `style.css` | Workspace layout, visual styles, and responsive rules. |
| `app.js` | Session and connection UI, search interactions, and workspace initialization. |
| `inbox.js` | Conversation list, reply polling, notifications, and per-comment reply or draft actions. |
| `publishing.js` | Post composer, hashtags, media selection, and publishing feedback. |
| `socialbot.js` | Post selection, shared reply review, publishing progress, and per-post outcomes. |
| `socialbot.css` | Responsive styles for the SocialBot dialog. |
| `agev0.html` | Standalone Agev0 demo page. |
| `agev0.css` | Styles for the demo and draft studio. |
| `agev0-demo.js` | Sample thread, editable drafts, and simulated sends. |
| `agev0-library.css` | Styles for the source library dialog. |
| `agev0-library.js` | Add Docs, indexed document list, and removal. |
| `agev0-sources.js` | Shared rendering helpers for draft sources and citations. |

[Root setup instructions](../README.md)
