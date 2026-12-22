"""Non-blocking SQLite read-only snapshot transaction helper (`DEFERRED` + `query_only=ON`)."""

from __future__ import annotations

import contextlib
from collections.abc import Iterator

from django.db import connections, transaction


@contextlib.contextmanager
def read_snapshot_atomic(alias: str = "default") -> Iterator[None]:
    """Enter a DEFERRED + `PRAGMA query_only=ON` read snapshot transaction on `alias`."""
    conn = connections[alias]
    conn.ensure_connection()
    prev_mode = getattr(conn, "transaction_mode", None)
    swap_deferred = (
        conn.vendor == "sqlite"
        and not conn.in_atomic_block
        and prev_mode == "IMMEDIATE"
    )
    raw_conn = conn.connection if conn.vendor == "sqlite" else None
    restore_query_only = False
    if raw_conn is not None:
        prev_row = raw_conn.execute("PRAGMA query_only;").fetchone()
        prev_qo = int(prev_row[0]) if prev_row else 0
        if prev_qo == 0:
            raw_conn.execute("PRAGMA query_only=ON;")
            restore_query_only = True
    if swap_deferred:
        conn.transaction_mode = "DEFERRED"
    try:
        with transaction.atomic(using=alias):
            yield
    finally:
        if swap_deferred:
            conn.transaction_mode = prev_mode
        if restore_query_only and raw_conn is not None:
            raw_conn.execute("PRAGMA query_only=OFF;")
