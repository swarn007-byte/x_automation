# Workspace backend

| File | Responsibility |
| --- | --- |
| `__init__.py` | Django app package marker. |
| `views.py` | Connection and OAuth handlers, search, post publishing, Inbox actions, demo endpoints, and Add Docs API. |
| `http.py` | Same-origin checks, JSON request parsing, and API error responses. |
| `providers.py` | Official X, Treg, and TwitterAPI.io clients and response normalization. |
| `inbox.py` | Syncs recent replies and opted-in DMs, groups public replies by root post, and sends to the selected comment. |
| `socialbot.py` | Searches X, verifies reply eligibility signals, and sends reviewed replies with a duplicate-send guard. |
| `drafting.py` | Selects source excerpts, builds Groq or Grok input, and returns a draft or review status with its evidence. |
| `documents.py` | Extracts and chunks PDF, DOCX, and TXT files. |
| `storage.py` | Persists the account's sources, sync checkpoint, and public threads. Runs keyword or hybrid source retrieval. |
| `schema.sql` | Idempotent schema for the compatible Agev0 PostgreSQL tables, indexes, and pgvector extension. |
| `demo_data.json` | Sample post, comments, and profile posts used by the Agev0 demo. |
| `tests.py` | Django API tests for demo access, connection and origin handling, Inbox, drafting, and provider error reporting. |

Inbox reads a provider's recent public activity, groups each message under the root post, and keeps the immediate parent ID for reply targeting. Drafting combines this thread context with evidence from the source library. Posting and reply endpoints are called from explicit submit actions.

[Root setup instructions](../README.md)
