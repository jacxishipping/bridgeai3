from __future__ import annotations

import contextlib
import threading

from ai_bridge.control.db import PostgresConnection


class FakeCursor:
    def __init__(self):
        self.calls = []
        self._row = None

    def execute(self, sql, parameters):
        self.calls.append((sql, parameters))
        self._row = (True,) if "pg_advisory_unlock" in sql else (None,)

    def fetchone(self):
        return self._row


class FakeConnection:
    def __init__(self):
        self.fake_cursor = FakeCursor()
        self.commits = 0
        self.closed = False

    def cursor(self):
        return self.fake_cursor

    def commit(self):
        self.commits += 1

    def close(self):
        self.closed = True


class FakePool:
    def __init__(self, connection):
        self.fake_connection = connection

    @contextlib.contextmanager
    def connection(self):
        yield self.fake_connection


def test_device_advisory_lock_uses_same_key_for_session_lock_and_unlock():
    connection = FakeConnection()
    db = PostgresConnection.__new__(PostgresConnection)
    db._pool = FakePool(connection)
    db._lock = threading.RLock()
    db._conn = None

    with db.device_advisory_lock("device-42"):
        assert connection.commits == 1
        assert connection.fake_cursor.calls[0][0] == "SELECT pg_advisory_lock(%s)"

    assert connection.commits == 2
    assert connection.fake_cursor.calls[1][0] == "SELECT pg_advisory_unlock(%s)"
    assert connection.fake_cursor.calls[0][1] == connection.fake_cursor.calls[1][1]
    assert connection.fake_cursor.calls[0][1][0] < 2**63
    assert connection.fake_cursor.calls[0][1][0] >= -(2**63)


def test_device_advisory_lock_releases_when_work_fails():
    connection = FakeConnection()
    db = PostgresConnection.__new__(PostgresConnection)
    db._pool = FakePool(connection)
    db._lock = threading.RLock()
    db._conn = None

    try:
        with db.device_advisory_lock("device-42"):
            raise ValueError("step failed")
    except ValueError as exc:
        assert str(exc) == "step failed"
    else:
        raise AssertionError("the workflow error should propagate")

    assert [call[0] for call in connection.fake_cursor.calls] == [
        "SELECT pg_advisory_lock(%s)",
        "SELECT pg_advisory_unlock(%s)",
    ]
