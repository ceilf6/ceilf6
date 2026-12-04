"""Shared helpers for the comment API tests."""

from __future__ import annotations

from collections.abc import Callable
from typing import Any, TypeVar

from django.db import connection
from django.test.utils import CaptureQueriesContext

T = TypeVar("T")

# Transaction control statements are recorded in `connection.queries` but are
# not business queries; `assertNumQueries` cannot filter them out.
_TRANSACTION_CONTROL_PREFIXES = (
    "BEGIN",
    "COMMIT",
    "END",
    "ROLLBACK",
    "SAVEPOINT",
    "RELEASE",
)


def is_transaction_control_query(sql: str) -> bool:
    """Return True for BEGIN/COMMIT/SAVEPOINT/RELEASE/ROLLBACK statements."""
    return sql.strip().upper().startswith(_TRANSACTION_CONTROL_PREFIXES)


def count_business_queries(
    func: Callable[..., T], *args: Any, **kwargs: Any
) -> tuple[int, T]:
    """Run `func` and count its queries excluding transaction control statements."""
    with CaptureQueriesContext(connection) as captured:
        result = func(*args, **kwargs)
    business = [
        query
        for query in captured.captured_queries
        if not is_transaction_control_query(query["sql"])
    ]
    return len(business), result


def assert_business_queries(
    case: Any,
    expected: int,
    func: Callable[..., T],
    *args: Any,
    **kwargs: Any,
) -> T:
    """Assert the business query count of `func` and return its result."""
    count, result = count_business_queries(func, *args, **kwargs)
    case.assertEqual(
        count,
        expected,
        msg=f"expected {expected} business queries, got {count}",
    )
    return result
