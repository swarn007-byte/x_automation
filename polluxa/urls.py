from django.conf import settings
from django.urls import path, re_path
from django.views.static import serve

from workspace import socialbot, views


def public_file(request, asset='index.html'):
    # Local prototype assets have fixed root-level names used by the browser modules.
    return serve(request, asset, document_root=settings.BASE_DIR / 'public')


urlpatterns = [
    path('', public_file),
    path('api/session', views.session_info),
    path('api/treg/connect', views.provider_connect, {'provider': 'treg'}),
    path('api/twitterapi/connect', views.provider_connect, {'provider': 'twitterapi'}),
    path('auth/x', views.x_authorize),
    path('auth/x/callback', views.x_callback),
    path('api/disconnect', views.disconnect),
    path('api/posts', views.search_posts),
    path('api/replies', views.search_reply),
    path('api/socialbot/posts', socialbot.posts),
    path('api/socialbot/reply', socialbot.reply),
    path('api/publish', views.publish),
    path('api/inbox', views.inbox_status),
    path('api/inbox/track', views.track_post),
    path('api/inbox/dm-access', views.dm_access),
    re_path(r'^api/inbox/threads/(?P<thread_id>[a-z0-9-]+)/(?P<action>read|reply|follow|draft)$', views.thread_action),
    path('api/agev0/demo', views.demo_data),
    path('api/agev0/demo/draft', views.demo_draft),
    path('api/agev0/library/<str:mode>', views.library),
    path('api/agev0/library/<str:mode>/remove', views.library, {'remove': True}),
    re_path(r'^(?P<asset>[a-zA-Z0-9-]+\.(?:js|css|html))$', public_file),
]
