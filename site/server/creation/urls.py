"""URL routing for `/api/creation/*`."""

from __future__ import annotations

from django.urls import path

from creation.random_sparks import (
    random_records_delete_view,
    random_records_save_view,
    random_state_view,
    random_tags_view,
)
from creation.views import (
    session_detail_view,
    session_input_cancel_view,
    session_inputs_view,
    session_report_meta_view,
    session_report_view,
    session_steps_view,
    session_unlock_view,
    sessions_list_view,
    sync_cursor_view,
    sync_ingest_view,
    sync_inputs_claim_view,
    sync_inputs_heartbeat_view,
)

urlpatterns = [
    path("sessions/", sessions_list_view, name="creation-sessions"),
    path("sessions/<str:slug>/", session_detail_view, name="creation-session-detail"),
    path(
        "sessions/<str:slug>/steps/",
        session_steps_view,
        name="creation-session-steps",
    ),
    path(
        "sessions/<str:slug>/unlock/",
        session_unlock_view,
        name="creation-session-unlock",
    ),
    path(
        "sessions/<str:slug>/inputs/",
        session_inputs_view,
        name="creation-session-inputs",
    ),
    path(
        "sessions/<str:slug>/inputs/<str:input_id>/cancel/",
        session_input_cancel_view,
        name="creation-session-input-cancel",
    ),
    path(
        "sessions/<str:slug>/report/",
        session_report_view,
        name="creation-session-report",
    ),
    path(
        "sessions/<str:slug>/report/meta/",
        session_report_meta_view,
        name="creation-session-report-meta",
    ),
    path("sync/cursor/", sync_cursor_view, name="creation-sync-cursor"),
    path("sync/", sync_ingest_view, name="creation-sync"),
    path(
        "sync/inputs/claim/",
        sync_inputs_claim_view,
        name="creation-sync-inputs-claim",
    ),
    path(
        "sync/inputs/heartbeat/",
        sync_inputs_heartbeat_view,
        name="creation-sync-inputs-heartbeat",
    ),
    path("random/state/", random_state_view, name="creation-random-state"),
    path(
        "random/records/save/",
        random_records_save_view,
        name="creation-random-records-save",
    ),
    path(
        "random/records/delete/",
        random_records_delete_view,
        name="creation-random-records-delete",
    ),
    path("random/tags/", random_tags_view, name="creation-random-tags"),
]
