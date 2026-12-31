"""Declarative Django settings for site/server."""

from __future__ import annotations

import os
from pathlib import Path
import sys
import tempfile

from django.core.exceptions import ImproperlyConfigured

from config.env import SERVER_DIR, bootstrap_env, resolve_runtime_settings

BASE_DIR = SERVER_DIR

SQLITE_INIT_COMMAND = (
    "PRAGMA journal_mode=WAL; "
    "PRAGMA synchronous=NORMAL; "
    "PRAGMA busy_timeout=5000; "
    "PRAGMA foreign_keys=ON;"
)

bootstrap_env(default_debug="false", environ=os.environ, base_dir=BASE_DIR)
_RUNTIME = resolve_runtime_settings(os.environ, base_dir=BASE_DIR)

SECRET_KEY = _RUNTIME.secret_key
DEBUG = _RUNTIME.debug
ALLOWED_HOSTS = _RUNTIME.allowed_hosts

DJANGO_ADMIN_PATH = _RUNTIME.admin_path
ALLAUTH_TRUSTED_PROXY_COUNT = _RUNTIME.trusted_proxy_count
ALLOW_GUEST_COMMENTS = _RUNTIME.allow_guest_comments
TOKENSIG_ENABLED = _RUNTIME.tokensig_enabled
TOKENSIG_DISABLE_FILE = _RUNTIME.tokensig_disable_file
TOKENSIG_ICON_MAP_FILE = _RUNTIME.tokensig_icon_map_file
TOKENSIG_EXTRA_REDIRECT_HOSTS = _RUNTIME.tokensig_extra_redirect_hosts
TOKENSIG_FEISHU_VERIFICATION_TOKENS = _RUNTIME.tokensig_feishu_verification_tokens
TOKENSIG_REPORT_RATE_LIMITS = {
    "device": ((2, 60),),
    "profile": ((40, 60),),
    "ip": ((60, 60),),
}
TOKENSIG_ROTATE_RATE_LIMITS = ((5, 3600),)
TOKENSIG_DELETE_DEVICE_RATE_LIMITS = ((30, 60),)
GIT_WRAPPED_ENABLED = _RUNTIME.git_wrapped_enabled
GIT_WRAPPED_DISABLE_FILE = _RUNTIME.git_wrapped_disable_file
GITHUB_TOKEN = _RUNTIME.github_token
GIT_WRAPPED_RATE_LIMITS = (
    (20, 60),
    (120, 3600),
)
CREATION_ENABLED = _RUNTIME.creation_enabled
CREATION_DISABLE_FILE = _RUNTIME.creation_disable_file
CREATION_INPUT_ENABLED = _RUNTIME.creation_input_enabled
CREATION_INPUT_DISABLE_FILE = _RUNTIME.creation_input_disable_file
CREATION_HEARTBEAT_STALE_SECONDS = 180
CREATION_UNLOCK_RATE_LIMITS = {
    "ip_slug": ((10, 900),),
    "ip": ((30, 900),),
}
CREATION_SYNC_RATE_LIMITS = {
    "ip": ((360, 60),),
    "token": ((300, 60),),
}
CREATION_INPUT_RATE_LIMITS = {
    "actor": ((10, 60), (60, 3600)),
    "ip": ((20, 60), (120, 3600)),
}
CREATION_SYNC_INPUT_RATE_LIMITS = {
    "ip": ((1200, 60),),
    "token": ((900, 60),),
}
CREATION_RANDOM_WRITE_RATE_LIMITS = {
    "user": ((120, 60),),
    "ip": ((240, 60),),
}
COMMENT_RATE_LIMITS = {
    "guest_ip": (
        (5, 60),
        (20, 3600),
    ),
    "member_user": (
        (10, 60),
    ),
    "member_ip": (
        (20, 60),
    ),
}
COMMENT_IMAGES_ENABLED = _RUNTIME.comment_images_enabled
COMMENT_IMAGES_DISABLE_FILE = _RUNTIME.comment_images_disable_file
ALLOW_GUEST_COMMENT_IMAGES = _RUNTIME.allow_guest_comment_images
COMMENT_IMAGE_UPLOAD_RATE_LIMITS = {
    "guest_ip": (
        (8, 60),
        (24, 3600),
    ),
    "member_user": (
        (20, 60),
        (80, 3600),
    ),
    "member_ip": (
        (30, 60),
        (120, 3600),
    ),
}
ANALYTICS_VISITOR_SALT = _RUNTIME.analytics_visitor_salt
ANALYTICS_RATE_LIMITS = (
    (60, 60),
    (1000, 3600),
)
ANALYTICS_RETAIN_DAYS = 180
ANALYTICS_COLLECT_BUSY_TIMEOUT_MS = 250
ANALYTICS_UNLISTED_PATHS_PER_DAY = 50
ANALYTICS_ALLOWED_ORIGINS = (
    "https://www.wangjinghong.com",
    "https://wangjinghong.com",
    *(
        (
            "http://localhost:5173",
            "http://127.0.0.1:5173",
            "http://localhost:8000",
            "http://127.0.0.1:8000",
        )
        if DEBUG
        else ()
    ),
)

INSTALLED_APPS = [
    "config.admin_site.UnifiedAdminConfig",
    "django.contrib.auth",
    "django.contrib.contenttypes",
    "django.contrib.sessions",
    "django.contrib.messages",
    "django.contrib.staticfiles",
    "accounts.apps.AccountsConfig",
    "comments.apps.CommentsConfig",
    "analytics.apps.AnalyticsConfig",
    "tokensig.apps.TokenSigConfig",
    "workshop.apps.WorkshopConfig",
    "creation.apps.CreationConfig",
    "allauth",
    "allauth.account",
]

MIDDLEWARE = [
    "django.middleware.security.SecurityMiddleware",
    "config.middleware.DynamicRouteNoStoreMiddleware",
    "creation.middleware.CreationKillSwitchMiddleware",
    "django.contrib.sessions.middleware.SessionMiddleware",
    "django.middleware.common.CommonMiddleware",
    "django.middleware.csrf.CsrfViewMiddleware",
    "django.contrib.auth.middleware.AuthenticationMiddleware",
    "django.contrib.messages.middleware.MessageMiddleware",
    "allauth.account.middleware.AccountMiddleware",
    "creation.middleware.CreationUnlockCookieMiddleware",
    "django.middleware.clickjacking.XFrameOptionsMiddleware",
]

ROOT_URLCONF = "config.urls"

TEMPLATES = [
    {
        "BACKEND": "django.template.backends.django.DjangoTemplates",
        "DIRS": [BASE_DIR / "templates"],
        "APP_DIRS": True,
        "OPTIONS": {
            "context_processors": [
                "django.template.context_processors.request",
                "django.contrib.auth.context_processors.auth",
                "django.contrib.messages.context_processors.messages",
                "accounts.context_processors.account_feedback",
                "accounts.context_processors.site_theme",
            ],
        },
    },
]

WSGI_APPLICATION = "config.wsgi.application"

_IS_TEST_COMMAND = (
    os.environ.get("_WJH_RUNNING_TESTS") == "1"
    and len(sys.argv) > 1
    and Path(sys.argv[0]).name == "manage.py"
    and sys.argv[1] == "test"
)
if _IS_TEST_COMMAND and not os.environ.get("COMMENT_IMAGES_PATH", "").strip():
    _TEST_COMMENT_IMAGES_TMPDIR = Path(
        tempfile.mkdtemp(prefix="wjh-test-cimg-")
    )
    COMMENT_IMAGES_ROOT = _TEST_COMMENT_IMAGES_TMPDIR
else:
    _TEST_COMMENT_IMAGES_TMPDIR = None
    COMMENT_IMAGES_ROOT = _RUNTIME.comment_images_dir

if _IS_TEST_COMMAND and not os.environ.get("SQLITE_BACKUPS_PATH", "").strip():
    _TEST_BACKUPS_TMPDIR = Path(tempfile.mkdtemp(prefix="wjh-test-backups-"))
    SQLITE_BACKUPS_ROOT = _TEST_BACKUPS_TMPDIR
else:
    _TEST_BACKUPS_TMPDIR = None
    SQLITE_BACKUPS_ROOT = _RUNTIME.sqlite_backups_dir
_RAW_TEST_SQLITE_FILE = (
    os.environ.get("DJANGO_TEST_SQLITE_FILE", "").strip()
    if _IS_TEST_COMMAND
    else ""
)

_DEFAULT_DATABASE: dict[str, object] = {
    "ENGINE": "django.db.backends.sqlite3",
    "NAME": _RUNTIME.sqlite_name,
    "OPTIONS": {
        "timeout": 5,
        "transaction_mode": "IMMEDIATE",
        "init_command": SQLITE_INIT_COMMAND,
    },
}

DATABASES: dict[str, dict[str, object]] = {"default": _DEFAULT_DATABASE}
if _IS_TEST_COMMAND and not _RAW_TEST_SQLITE_FILE:
    ANALYTICS_READ_DB_ALIAS = "default"
elif _IS_TEST_COMMAND and _RAW_TEST_SQLITE_FILE:
    if _RAW_TEST_SQLITE_FILE == ":memory:":
        raise ImproperlyConfigured(
            "DJANGO_TEST_SQLITE_FILE must be a filesystem path, not ':memory:'."
        )
    _candidate_test_path = Path(_RAW_TEST_SQLITE_FILE).expanduser()
    _resolved_test_sqlite = (
        _candidate_test_path
        if _candidate_test_path.is_absolute()
        else (BASE_DIR / _candidate_test_path)
    ).resolve()
    _protected_runtime_paths = {(BASE_DIR / "var" / "db.sqlite3").resolve()}
    if _RUNTIME.sqlite_name != ":memory:":
        _protected_runtime_paths.add(Path(_RUNTIME.sqlite_name).resolve())

    def _collides_with_runtime_db(candidate: Path, protected: Path) -> bool:
        if candidate == protected:
            return True
        try:
            if candidate.exists() and protected.exists():
                return os.path.samefile(candidate, protected)
        except OSError:
            return False
        return False

    if any(
        _collides_with_runtime_db(_resolved_test_sqlite, p)
        for p in _protected_runtime_paths
    ):
        raise ImproperlyConfigured(
            "DJANGO_TEST_SQLITE_FILE must not resolve to the runtime SQLITE_PATH."
        )
    _resolved_test_sqlite.parent.mkdir(parents=True, exist_ok=True)
    _DEFAULT_DATABASE["TEST"] = {"NAME": str(_resolved_test_sqlite)}
    DATABASES["analytics_ro"] = {
        "ENGINE": "django.db.backends.sqlite3",
        "NAME": _resolved_test_sqlite,
        "OPTIONS": {
            "timeout": 5,
            "transaction_mode": "DEFERRED",
            "init_command": SQLITE_INIT_COMMAND + " PRAGMA query_only=ON;",
        },
        "TEST": {"MIRROR": "default"},
    }
    ANALYTICS_READ_DB_ALIAS = "analytics_ro"
elif _RUNTIME.sqlite_name != ":memory:":
    DATABASES["analytics_ro"] = {
        "ENGINE": "django.db.backends.sqlite3",
        "NAME": _RUNTIME.sqlite_name,
        "OPTIONS": {
            "timeout": 5,
            "transaction_mode": "DEFERRED",
            "init_command": SQLITE_INIT_COMMAND + " PRAGMA query_only=ON;",
        },
        "TEST": {"MIRROR": "default"},
    }
    ANALYTICS_READ_DB_ALIAS = "analytics_ro"
else:
    ANALYTICS_READ_DB_ALIAS = "default"

CACHES = {
    "default": {
        "BACKEND": _RUNTIME.cache_backend,
        "LOCATION": _RUNTIME.cache_location,
        "OPTIONS": {
            "MAX_ENTRIES": 10000,
        },
    },
    "analytics_ratelimit": {
        "BACKEND": _RUNTIME.analytics_ratelimit_cache_backend,
        "LOCATION": _RUNTIME.analytics_ratelimit_cache_location,
        "OPTIONS": {
            "MAX_ENTRIES": 10000,
        },
    },
}

AUTH_USER_MODEL = "accounts.User"

AUTHENTICATION_BACKENDS = [
    "django.contrib.auth.backends.ModelBackend",
    "allauth.account.auth_backends.AuthenticationBackend",
]

AUTH_PASSWORD_VALIDATORS = [
    {
        "NAME": "django.contrib.auth.password_validation.UserAttributeSimilarityValidator",
        "OPTIONS": {
            "user_attributes": ("username", "email", "display_name"),
        },
    },
    {
        "NAME": "django.contrib.auth.password_validation.MinimumLengthValidator",
    },
    {
        "NAME": "django.contrib.auth.password_validation.CommonPasswordValidator",
    },
    {
        "NAME": "django.contrib.auth.password_validation.NumericPasswordValidator",
    },
]

LOGIN_URL = "/accounts/login/"
LOGIN_REDIRECT_URL = "/"
LOGOUT_REDIRECT_URL = "/"
ACCOUNT_LOGOUT_REDIRECT_URL = "/"
ACCOUNT_EMAIL_CONFIRMATION_ANONYMOUS_REDIRECT_URL = (
    "/accounts/login/?confirmed=1"
)

ACCOUNT_ADAPTER = "accounts.adapter.AccountAdapter"
ACCOUNT_FORMS = {
    "login": "accounts.forms.AccountLoginForm",
    "reset_password": "accounts.forms.AccountResetPasswordForm",
    "signup": "accounts.forms.AccountSignupForm",
}
ACCOUNT_USER_DISPLAY = "accounts.adapter.user_display"
ACCOUNT_LOGIN_METHODS = {"email"}
ACCOUNT_SIGNUP_FIELDS = ["email*", "password1*", "password2*"]
ACCOUNT_EMAIL_VERIFICATION = "mandatory"
ACCOUNT_UNIQUE_EMAIL = True
ACCOUNT_MAX_EMAIL_ADDRESSES = 1
ACCOUNT_PREVENT_ENUMERATION = True
ACCOUNT_EMAIL_UNKNOWN_ACCOUNTS = False
ACCOUNT_LOGOUT_ON_GET = False
ACCOUNT_EMAIL_SUBJECT_PREFIX = "[wangjinghong.com] "
ACCOUNT_DEFAULT_HTTP_PROTOCOL = "http" if DEBUG else "https"

LANGUAGE_CODE = "zh-hans"
TIME_ZONE = "Asia/Shanghai"
USE_I18N = True
USE_TZ = True

# Use /django-static/ so Django Admin static assets never collide with Vite's /static/ bundle dir.
STATIC_URL = "/django-static/"
STATIC_ROOT = BASE_DIR / "staticfiles"

EMAIL_BACKEND = _RUNTIME.email_backend
EMAIL_FILE_PATH = str(_RUNTIME.email_file_path)
EMAIL_HOST = _RUNTIME.email_host
EMAIL_PORT = _RUNTIME.email_port
EMAIL_HOST_USER = _RUNTIME.email_host_user
EMAIL_HOST_PASSWORD = _RUNTIME.email_host_password
EMAIL_USE_SSL = _RUNTIME.email_use_ssl
EMAIL_USE_TLS = _RUNTIME.email_use_tls
EMAIL_TIMEOUT = _RUNTIME.email_timeout
DEFAULT_FROM_EMAIL = _RUNTIME.default_from_email

SESSION_COOKIE_HTTPONLY = True
SESSION_COOKIE_SAMESITE = "Lax"
SESSION_COOKIE_SECURE = not DEBUG

CSRF_COOKIE_HTTPONLY = True
CSRF_COOKIE_SAMESITE = "Lax"
CSRF_COOKIE_SECURE = not DEBUG
CSRF_FAILURE_VIEW = "config.http.csrf_failure_view"

SECURE_CONTENT_TYPE_NOSNIFF = True
X_FRAME_OPTIONS = "DENY"
if not DEBUG:
    # Requires front-end Nginx reverse proxy to overwrite X-Forwarded-Proto.
    SECURE_PROXY_SSL_HEADER = ("HTTP_X_FORWARDED_PROTO", "https")

TEST_RUNNER = "config.test_runner.ServerDiscoverRunner"

DEFAULT_AUTO_FIELD = "django.db.models.BigAutoField"
