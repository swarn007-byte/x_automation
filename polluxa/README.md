# Django project configuration

| File | Responsibility |
| --- | --- |
| `__init__.py` | Project package marker. |
| `settings.py` | Loads the root `.env`, sets the allowed browser origin, and configures server-side sessions and middleware. |
| `urls.py` | Routes account connection, publishing, Inbox, Agev0, and document requests. Serves the root-level prototype pages and browser assets. |
| `wsgi.py` | Exposes the Django WSGI application. |

Local sessions use Django's in-memory cache. A server restart clears the connection session. PostgreSQL-backed sources and public Inbox history can be restored after reconnecting the same account.

[Root setup instructions](../README.md)
