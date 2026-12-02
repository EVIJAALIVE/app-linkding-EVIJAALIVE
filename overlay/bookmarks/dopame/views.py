import json
from datetime import timedelta

from django.contrib.auth import authenticate, login
from django.contrib.auth.decorators import login_required
from django.contrib.auth.models import User
from django.contrib.auth.password_validation import validate_password
from django.core.exceptions import ValidationError
from django.http import HttpResponse, JsonResponse
from django.shortcuts import redirect, render
from django.utils import timezone
from django.views.decorators.http import require_GET, require_http_methods

from bookmarks.models import Bookmark, BookmarkSearch
from bookmarks.queries import query_bookmarks
from bookmarks.services import bookmarks as bookmark_service
from bookmarks.services.http_client import RequestException, get as http_get
from bookmarks.validators import BookmarkURLValidator

MAX_PASTE = 50
MAX_HEALTH = 20


def _json_error(code, message, status):
    return JsonResponse({"code": code, "message": message}, status=status)


def _bookmark_payload(bookmark):
    return {
        "id": bookmark.id,
        "url": bookmark.url,
        "title": bookmark.title,
        "tags": list(bookmark.tag_names),
        "is_archived": bookmark.is_archived,
        "unread": bookmark.unread,
    }


def _read_json(request):
    try:
        data = json.loads(request.body.decode("utf-8") or "{}")
    except (UnicodeDecodeError, json.JSONDecodeError):
        return None
    if not isinstance(data, dict):
        return None
    return data


def _require_user(request):
    if not request.user.is_authenticated:
        return _json_error("unauthorized", "还没有登录。请先 create_admin 或 login。", 401)
    return None


def _tag_string(tags):
    if isinstance(tags, list):
        return ",".join(str(tag) for tag in tags)
    if isinstance(tags, str):
        return tags.replace(" ", ",")
    return ""


def setup(request):
    if User.objects.exists():
        return redirect("login")

    error = ""
    username = ""
    if request.method == "POST":
        username = request.POST.get("username", "").strip()
        password = request.POST.get("password", "")
        confirm = request.POST.get("password_confirm", "")
        if not username or not password:
            error = "请填写用户名和密码。Enter a username and a password."
        elif password != confirm:
            error = "两次密码不一致。The passwords do not match."
        else:
            user = User(username=username, is_superuser=True, is_staff=True)
            user.set_password(password)
            try:
                validate_password(password, user)
                user.full_clean()
            except ValidationError as exc:
                error = " ".join(exc.messages)
            else:
                user.save()
                login(request, user)
                return redirect("linkding:bookmarks.index")

    return render(request, "dopame/setup.html", {"error": error, "username": username})


@login_required
@require_http_methods(["GET", "POST"])
def paste(request):
    created = []
    errors = []
    tags = ""
    raw = ""
    mark_unread = False
    if request.method == "POST":
        raw = request.POST.get("urls", "")
        tags = request.POST.get("tags", "")
        mark_unread = request.POST.get("unread") == "on"
        urls = []
        for line in raw.splitlines():
            value = line.strip()
            if value and not value.startswith("#"):
                urls.append(value)
        if len(urls) > MAX_PASTE:
            errors.append(f"一次最多 {MAX_PASTE} 条。At most {MAX_PASTE} URLs at once.")
            urls = urls[:MAX_PASTE]
        tag_string = _tag_string(tags)
        validate_url = BookmarkURLValidator()
        for url in urls:
            try:
                validate_url(url)
                bookmark = Bookmark(url=url, title="", unread=mark_unread)
                saved = bookmark_service.create_bookmark(bookmark, tag_string, request.user)
                created.append(saved)
            except ValidationError as exc:
                message = "; ".join(exc.messages) if hasattr(exc, "messages") else str(exc)
                errors.append(f"{url}: {message}")
            except Exception as exc:
                errors.append(f"{url}: {exc}")
    return render(
        request,
        "dopame/paste.html",
        {"created": created, "errors": errors, "tags": tags, "raw": raw, "mark_unread": mark_unread},
    )


@login_required
@require_http_methods(["GET", "POST"])
def digest(request):
    since = timezone.now() - timedelta(days=7)
    items = list(
        Bookmark.objects.filter(owner=request.user, unread=True, is_archived=False, date_added__gte=since).order_by(
            "-date_added"
        )
    )
    marked = 0
    if request.method == "POST":
        ids = [item.id for item in items]
        if ids:
            bookmark_service.mark_bookmarks_as_read(ids, request.user)
            marked = len(ids)
        items = []
    return render(request, "dopame/digest.html", {"items": items, "marked": marked, "since": since})


@login_required
@require_GET
def export_page(request):
    return render(request, "dopame/export.html", {"q": request.GET.get("q", "")})


@login_required
@require_GET
def export_markdown(request):
    query = request.GET.get("q", "")
    search = BookmarkSearch(q=query)
    bookmarks = list(query_bookmarks(request.user, request.user.profile, search)[:500])
    lines = ["# Linkding bookmarks", ""]
    if query:
        lines.append(f"Search: `{query}`")
        lines.append("")
    for bookmark in bookmarks:
        title = bookmark.resolved_title.replace("[", "\\[").replace("]", "\\]")
        tags = " ".join(f"#{name}" for name in bookmark.tag_names)
        suffix = f" {tags}" if tags else ""
        lines.append(f"- [{title}]({bookmark.url}){suffix}")
    if not bookmarks:
        lines.append("_No bookmarks matched._")
    body = "\n".join(lines) + "\n"
    response = HttpResponse(body, content_type="text/markdown; charset=utf-8")
    response["Content-Disposition"] = 'attachment; filename="linkding.md"'
    return response


@login_required
@require_http_methods(["GET", "POST"])
def health(request):
    rows = []
    if request.method == "POST":
        bookmarks = Bookmark.objects.filter(owner=request.user, is_archived=False).order_by("-date_added")[:MAX_HEALTH]
        for bookmark in bookmarks:
            status = ""
            detail = ""
            try:
                upstream = http_get(bookmark.url, timeout=8, allow_redirects=True, stream=True)
                status = str(upstream.status_code)
                upstream.close()
            except RequestException as exc:
                detail = str(exc)
            rows.append({"bookmark": bookmark, "status": status, "detail": detail})
    return render(request, "dopame/health.html", {"rows": rows, "limit": MAX_HEALTH})


@require_http_methods(["POST"])
def api_admin(request):
    data = _read_json(request)
    if data is None:
        return _json_error("bad_args", "需要 JSON 对象。", 400)
    username = data.get("username")
    password = data.get("password")
    if not isinstance(username, str) or not isinstance(password, str):
        return _json_error("bad_args", "username 和 password 都必须是字符串。", 400)
    username = username.strip()
    if not username or not password:
        return _json_error("bad_args", "username 和 password 不能为空。", 400)
    if User.objects.exists():
        return _json_error("exists", "已经有用户了。请改用 login。", 409)
    user = User(username=username, is_superuser=True, is_staff=True)
    user.set_password(password)
    try:
        validate_password(password, user)
        user.full_clean()
    except ValidationError as exc:
        message = "; ".join(exc.messages) if hasattr(exc, "messages") else str(exc)
        return _json_error("bad_args", message, 400)
    user.save()
    login(request, user)
    return JsonResponse({"username": user.username, "created": True})


@require_http_methods(["POST"])
def api_login(request):
    data = _read_json(request)
    if data is None:
        return _json_error("bad_args", "需要 JSON 对象。", 400)
    username = data.get("username")
    password = data.get("password")
    if not isinstance(username, str) or not isinstance(password, str):
        return _json_error("bad_args", "username 和 password 都必须是字符串。", 400)
    user = authenticate(request, username=username, password=password)
    if user is None:
        return _json_error("unauthorized", "用户名或密码不正确。", 401)
    login(request, user)
    return JsonResponse({"username": user.username})


@require_http_methods(["POST"])
def api_bookmarks(request):
    denied = _require_user(request)
    if denied:
        return denied
    data = _read_json(request)
    if data is None:
        return _json_error("bad_args", "需要 JSON 对象。", 400)
    url = data.get("url")
    if not isinstance(url, str) or not url.strip():
        return _json_error("bad_args", "url 必须是非空字符串。", 400)
    title = data.get("title") or ""
    description = data.get("description") or ""
    if not isinstance(title, str) or not isinstance(description, str):
        return _json_error("bad_args", "title 和 description 必须是字符串。", 400)
    try:
        BookmarkURLValidator()(url.strip())
    except ValidationError as exc:
        message = "; ".join(exc.messages) if hasattr(exc, "messages") else str(exc)
        return _json_error("bad_args", message, 400)
    bookmark = Bookmark(url=url.strip(), title=title, description=description)
    saved = bookmark_service.create_bookmark(bookmark, _tag_string(data.get("tags")), request.user)
    if not saved.title and not title:
        try:
            bookmark_service.enhance_with_website_metadata(saved)
            saved.refresh_from_db()
        except Exception:
            pass
    return JsonResponse(_bookmark_payload(saved))


@require_GET
def api_search(request):
    denied = _require_user(request)
    if denied:
        return denied
    query = request.GET.get("q", "")
    if not isinstance(query, str):
        return _json_error("bad_args", "q 必须是字符串。", 400)
    search = BookmarkSearch(q=query)
    found = query_bookmarks(request.user, request.user.profile, search)[:50]
    return JsonResponse({"q": query, "bookmarks": [_bookmark_payload(bookmark) for bookmark in found]})


@require_http_methods(["POST"])
def api_archive(request):
    denied = _require_user(request)
    if denied:
        return denied
    data = _read_json(request)
    if data is None:
        return _json_error("bad_args", "需要 JSON 对象。", 400)
    bookmark = None
    if data.get("id") not in (None, ""):
        try:
            bookmark_id = int(data.get("id"))
        except (TypeError, ValueError):
            return _json_error("bad_args", "id 必须是整数。", 400)
        bookmark = Bookmark.objects.filter(owner=request.user, id=bookmark_id).first()
    elif isinstance(data.get("url"), str) and data.get("url"):
        bookmark = Bookmark.query_existing(request.user, data["url"]).first()
    else:
        return _json_error("bad_args", "需要 id 或 url。", 400)
    if bookmark is None:
        return _json_error("not_found", "没有找到这本书签。", 404)
    bookmark_service.archive_bookmark(bookmark)
    bookmark.refresh_from_db()
    return JsonResponse(_bookmark_payload(bookmark))
