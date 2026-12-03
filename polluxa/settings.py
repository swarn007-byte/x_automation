import os
from pathlib import Path
from urllib.parse import urlsplit

from django.core.exceptions import ImproperlyConfigured
from dotenv import load_dotenv

BASE_DIR = Path(__file__).resolve().parent.parent
load_dotenv(BASE_DIR / '.env')
SECRET_KEY = os.getenv('SESSION_SECRET')
if not SECRET_KEY:
    raise ImproperlyConfigured('Set SESSION_SECRET in the local .env file.')

DEBUG = os.getenv('DJANGO_DEBUG', '0') == '1'
HOST = os.getenv('HOST', '127.0.0.1')
PORT = os.getenv('PORT', '3000')
host_url = f'[{HOST}]' if ':' in HOST else HOST
X_REDIRECT_URI = os.getenv('X_REDIRECT_URI') or f'http://{host_url}:{PORT}/auth/x/callback'
redirect = urlsplit(X_REDIRECT_URI)
if redirect.scheme not in ('http', 'https') or not redirect.hostname or redirect.username:
    raise ImproperlyConfigured('Set X_REDIRECT_URI to an HTTP(S) callback URL.')
ORIGIN = f'{redirect.scheme}://{redirect.netloc}'
ALLOWED_HOSTS = ['localhost', '127.0.0.1', '[::1]', redirect.hostname]
LOCAL_PROVIDER = HOST in ('127.0.0.1', '::1', 'localhost') and redirect.hostname in ('localhost', '127.0.0.1', '::1')

ROOT_URLCONF = 'polluxa.urls'
WSGI_APPLICATION = 'polluxa.wsgi.application'
INSTALLED_APPS = ['django.contrib.sessions', 'workspace']
MIDDLEWARE = [
    'django.middleware.security.SecurityMiddleware',
    'django.contrib.sessions.middleware.SessionMiddleware',
    'workspace.http.LocalApiMiddleware',
    'django.middleware.csrf.CsrfViewMiddleware',
    'django.middleware.clickjacking.XFrameOptionsMiddleware',
]
CACHES = {'default': {'BACKEND': 'django.core.cache.backends.locmem.LocMemCache', 'LOCATION': 'polluxa-sessions', 'OPTIONS': {'MAX_ENTRIES': 1000}}}
SESSION_ENGINE = 'django.contrib.sessions.backends.cache'
SESSION_COOKIE_NAME = 'polluxa_sid'
SESSION_COOKIE_HTTPONLY = True
SESSION_COOKIE_SAMESITE = 'Lax'
SESSION_COOKIE_SECURE = redirect.scheme == 'https'
SESSION_COOKIE_AGE = 7200
DATA_UPLOAD_MAX_MEMORY_SIZE = 8192
DATA_UPLOAD_MAX_NUMBER_FIELDS = 12
DATA_UPLOAD_MAX_NUMBER_FILES = 4
FILE_UPLOAD_MAX_MEMORY_SIZE = 0
USE_TZ = True
DEFAULT_AUTO_FIELD = 'django.db.models.BigAutoField'
