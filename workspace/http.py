import json
from functools import wraps

from django.conf import settings
from django.core.exceptions import SuspiciousOperation
from django.http import JsonResponse
from django.views.decorators.csrf import csrf_exempt


class ApiError(Exception):
    def __init__(self, message, status=502, upstream=None, billing=None):
        super().__init__(message)
        self.status = status
        self.upstream = upstream or status
        self.billing = billing


class LocalApiMiddleware:
    """The vanilla browser client sends Origin on its JSON and multipart requests."""
    def __init__(self, get_response):
        self.get_response = get_response

    def __call__(self, request):
        if request.path_info.startswith(('/api/', '/auth/')):
            if request.get_host().lower() != settings.ORIGIN.split('://', 1)[1].lower():
                return JsonResponse({'error': 'Open the prototype using its configured origin.'}, status=403)
            if request.path_info.startswith('/api/') and request.method not in ('GET', 'HEAD', 'OPTIONS'):
                if request.headers.get('Origin') != settings.ORIGIN:
                    return JsonResponse({'error': 'Open the prototype using its configured origin.'}, status=403)
            response = self.get_response(request)
            response['Cache-Control'] = 'no-store'
            return response
        return self.get_response(request)


def body(request):
    if request.content_type != 'application/json':
        return request.POST
    try:
        value = json.loads(request.body or b'{}')
    except (ValueError, UnicodeError) as error:
        raise ApiError('Invalid request body.', 400) from error
    if not isinstance(value, dict):
        raise ApiError('Invalid request body.', 400)
    return value


def api(methods, connected=False):
    def decorate(view):
        @csrf_exempt  # LocalApiMiddleware enforces the exact Origin for every API write.
        @wraps(view)
        def wrapped(request, *args, **kwargs):
            try:
                if request.method not in methods:
                    response = JsonResponse({'error': 'Method not allowed.'}, status=405)
                    response['Allow'] = ', '.join(methods)
                    return response
                if connected:
                    from .providers import available
                    provider = request.session.get('provider')
                    if not request.session.get('account') or not available().get(provider) or (
                        provider == 'direct' and not request.session.get('token')
                    ):
                        raise ApiError('Connect X first.', 401)
                result = view(request, *args, **kwargs)
                return JsonResponse(result) if isinstance(result, dict) else result
            except ApiError as error:
                response = JsonResponse({'error': str(error)}, status=error.status)
                if retry := getattr(error, 'retry_after', None):
                    response['Retry-After'] = str(retry)
                return response
            except SuspiciousOperation:
                return JsonResponse({'error': 'Invalid or oversized request.'}, status=400)
        return wrapped
    return decorate
