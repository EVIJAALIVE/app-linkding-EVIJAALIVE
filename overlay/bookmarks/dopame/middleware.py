from django.contrib.auth.models import User
from django.http import HttpResponseRedirect
from django.middleware.csrf import get_token

ACTIONS_SNIPPET = b'<script type="module" src="/dopame/actions.js"></script>'


class DopameMiddleware:
    """Send first-run visitors to setup, and register manager actions on HTML pages."""

    def __init__(self, get_response):
        self.get_response = get_response

    def __call__(self, request):
        get_token(request)
        path = request.path
        if self._needs_setup(path):
            return HttpResponseRedirect("/dopame/setup")

        response = self.get_response(request)
        content_type = response.get("Content-Type", "")
        if "text/html" not in content_type or not hasattr(response, "content"):
            return response
        if ACTIONS_SNIPPET in response.content or b"</body>" not in response.content:
            return response
        response.content = response.content.replace(b"</body>", ACTIONS_SNIPPET + b"</body>", 1)
        if "Content-Length" in response:
            response["Content-Length"] = str(len(response.content))
        return response

    def _needs_setup(self, path):
        if path.startswith("/dopame/setup") or path.startswith("/dopame/api/") or path.startswith("/static/"):
            return False
        if path.startswith("/dopame/actions.js"):
            return False
        try:
            return not User.objects.exists()
        except Exception:
            return False
