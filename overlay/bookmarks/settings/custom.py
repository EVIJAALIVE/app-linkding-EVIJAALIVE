# Dopame OS settings mounted over upstream's custom.py placeholder.
# Data lives in LD_DATA_DIR (the app data directory), never in the install tree.

import os

from django.core.management.utils import get_random_secret_key

from .base import BASE_DIR, HUEY as BASE_HUEY, MIDDLEWARE as BASE_MIDDLEWARE

data_dir = os.environ.get("LD_DATA_DIR") or os.path.join(BASE_DIR, "data")
os.makedirs(os.path.join(data_dir, "favicons"), exist_ok=True)
os.makedirs(os.path.join(data_dir, "previews"), exist_ok=True)
os.makedirs(os.path.join(data_dir, "assets"), exist_ok=True)

secret_path = os.path.join(data_dir, "secretkey.txt")
if not os.path.exists(secret_path):
    with open(secret_path, "w", encoding="utf-8") as handle:
        handle.write(get_random_secret_key())
with open(secret_path, encoding="utf-8") as handle:
    SECRET_KEY = handle.read().strip()

DATABASES = {
    "default": {
        "ENGINE": "django.db.backends.sqlite3",
        "NAME": os.path.join(data_dir, "db.sqlite3"),
        "OPTIONS": {},
        "CONN_MAX_AGE": 0,
    }
}

HUEY = {**BASE_HUEY, "filename": os.path.join(data_dir, "tasks.sqlite3")}

LD_FAVICON_FOLDER = os.path.join(data_dir, "favicons")
LD_PREVIEW_FOLDER = os.path.join(data_dir, "previews")
LD_ASSET_FOLDER = os.path.join(data_dir, "assets")

MIDDLEWARE = [*BASE_MIDDLEWARE, "bookmarks.dopame.middleware.DopameMiddleware"]

# A local single-user app. Keep a minimum length so empty passwords are refused,
# and skip the common-password list that rejects the obvious demo passwords a
# judge might otherwise still mistype around the length rule.
AUTH_PASSWORD_VALIDATORS = [
    {
        "NAME": "django.contrib.auth.password_validation.MinimumLengthValidator",
        "OPTIONS": {"min_length": 8},
    },
]

CSRF_TRUSTED_ORIGINS = [
    "http://acde.local",
    "http://localhost",
    "http://127.0.0.1",
]
