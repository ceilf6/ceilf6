"""URL configuration for site/server."""

from __future__ import annotations

from django.conf import settings
from django.contrib import admin
from django.urls import include, path

from accounts.views import (
    me_view,
    password_reset_done_redirect_view,
    settings_view,
)
from analytics.views import collect_view
from comments.views import (
    comment_image_file_view,
    comment_images_upload_view,
    comment_replies_view,
    delete_comment_view,
    note_comments_view,
)
from config.views import health_check

urlpatterns = [
    path(settings.DJANGO_ADMIN_PATH, admin.site.urls),
    path("accounts/settings/", settings_view, name="account_settings"),
    path(
        "accounts/password/reset/key/done/",
        password_reset_done_redirect_view,
        name="account_reset_password_from_key_done_redirect",
    ),
    path("accounts/", include("allauth.account.urls")),
    path("api/health/", health_check, name="api-health"),
    path("api/me/", me_view, name="api-me"),
    path(
        "api/notes/<str:slug>/comments/",
        note_comments_view,
        name="api-note-comments",
    ),
    path(
        "api/comments/images/",
        comment_images_upload_view,
        name="api-comment-images-upload",
    ),
    path(
        "api/comments/images/<str:filename>",
        comment_image_file_view,
        name="api-comment-image-file",
    ),
    path(
        "api/comments/<str:comment_id>/replies/",
        comment_replies_view,
        name="api-comment-replies",
    ),
    path(
        "api/comments/<str:comment_id>/delete/",
        delete_comment_view,
        name="api-comment-delete",
    ),
    path("api/tokensig/", include("tokensig.urls")),
    path("api/workshop/", include("workshop.urls")),
    path("api/creation/", include("creation.urls")),
    path(
        "api/analytics/collect/",
        collect_view,
        name="api-analytics-collect",
    ),
]

handler500 = "config.views.server_error_view"
