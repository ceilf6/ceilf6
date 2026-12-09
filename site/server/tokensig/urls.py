"""URL routing for `/api/tokensig/*` (all mutations use POST to satisfy CDN GET/POST pass-through)."""

from __future__ import annotations

from django.urls import path

from tokensig.views import (
    feishu_callback_view,
    me_delete_device_view,
    me_init_view,
    me_rotate_token_view,
    me_view,
    redirect_view,
    report_view,
)

urlpatterns = [
    path("me/", me_view, name="tokensig-me"),
    path("me/init/", me_init_view, name="tokensig-me-init"),
    path("me/rotate-token/", me_rotate_token_view, name="tokensig-me-rotate-token"),
    path(
        "me/devices/<str:device_id>/delete/",
        me_delete_device_view,
        name="tokensig-me-delete-device",
    ),
    path("report/", report_view, name="tokensig-report"),
    path("feishu/callback/", feishu_callback_view, name="tokensig-feishu-callback"),
    path("u/<str:public_id>", redirect_view, name="tokensig-redirect"),
    path("u/<str:public_id>/", redirect_view, name="tokensig-redirect-slash"),
]
