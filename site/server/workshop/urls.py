"""URL routing for `/api/workshop/*`."""

from __future__ import annotations

from django.urls import path

from workshop.views import git_wrapped_view

urlpatterns = [
    path("git-wrapped/", git_wrapped_view, name="api-workshop-git-wrapped"),
]
