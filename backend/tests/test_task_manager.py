"""Tests for app.services.task_manager.

Covers the correctness fix for the unsynchronised ``_tasks`` dict: yt-dlp's
progress hook calls ``update_task`` from a worker thread while the cleanup
coroutine iterates the same dict. The fix uses a ``threading.Lock`` and a
snapshot in ``cleanup_expired``; these tests exercise that under real thread
contention.
"""

import asyncio
import os
import tempfile
import threading
import time

import pytest

from app.services.task_manager import Task, TaskManager


def test_create_and_get_task():
    tm = TaskManager(ttl_minutes=30)
    task = tm.create_task("https://youtu.be/abc", "best")
    assert isinstance(task, Task)
    assert tm.get_task(task.id) is task
    assert tm.get_task("does-not-exist") is None


def test_update_task_sets_fields_and_completed_at():
    tm = TaskManager()
    task = tm.create_task("https://youtu.be/abc", "best")
    assert task.completed_at is None

    tm.update_task(task.id, status="downloading", progress=42.0)
    assert task.status == "downloading"
    assert task.progress == 42.0
    assert task.completed_at is None  # not a terminal status

    tm.update_task(task.id, status="completed")
    assert task.completed_at is not None  # terminal status stamps completed_at


def test_update_unknown_task_is_noop():
    tm = TaskManager()
    tm.update_task("missing", status="completed")  # must not raise


def test_uses_threading_lock_not_asyncio_lock():
    """The lock must be acquirable from a plain worker thread (yt-dlp's
    progress hook runs there and cannot ``await`` an asyncio.Lock)."""
    tm = TaskManager()
    assert isinstance(tm._lock, type(threading.Lock()))


def test_lock_protects_concurrent_thread_updates():
    """update_task from many threads must not lose writes or corrupt the dict."""
    tm = TaskManager()
    tasks = [tm.create_task(f"https://youtu.be/{i}", "best") for i in range(20)]

    def worker(task_id):
        for p in range(100):
            tm.update_task(task_id, status="downloading", progress=float(p))

    threads = [threading.Thread(target=worker, args=(t.id,)) for t in tasks]
    for t in threads:
        t.start()
    for t in threads:
        t.join()

    # All tasks survived and reached the final written progress value.
    for t in tasks:
        assert tm.get_task(t.id).progress == 99.0


@pytest.mark.asyncio
async def test_cleanup_concurrent_with_thread_writes_does_not_crash():
    """Reproduces the original race: a worker thread mutating _tasks while the
    cleanup coroutine iterates it. The snapshot-under-lock fix prevents a
    'dictionary changed size during iteration' RuntimeError."""
    tm = TaskManager(ttl_minutes=30)
    stop = threading.Event()

    def churn():
        i = 0
        while not stop.is_set():
            t = tm.create_task(f"https://youtu.be/{i}", "best")
            tm.update_task(t.id, status="downloading", progress=1.0)
            i += 1

    writer = threading.Thread(target=churn)
    writer.start()
    try:
        # Hammer cleanup while the writer thread mutates the dict.
        for _ in range(200):
            await tm.cleanup_expired()  # must never raise RuntimeError
    finally:
        stop.set()
        writer.join()


@pytest.mark.asyncio
async def test_cleanup_expired_removes_old_tasks_and_unlinks_files():
    tm = TaskManager(ttl_minutes=30)

    # An expired completed task with a real file on disk.
    fd, path = tempfile.mkstemp()
    os.close(fd)
    expired = tm.create_task("https://youtu.be/old", "best")
    tm.update_task(expired.id, status="completed", file_path=path)
    expired.completed_at = time.time() - (31 * 60)  # 31 min ago, ttl is 30

    # A fresh task that must survive cleanup.
    fresh = tm.create_task("https://youtu.be/new", "best")
    tm.update_task(fresh.id, status="completed")

    await tm.cleanup_expired()

    assert tm.get_task(expired.id) is None
    assert not os.path.exists(path)  # file was unlinked
    assert tm.get_task(fresh.id) is not None  # within ttl, kept


@pytest.mark.asyncio
async def test_cleanup_expired_keeps_incomplete_tasks():
    """A task with no completed_at (still queued/downloading) is never reaped."""
    tm = TaskManager(ttl_minutes=0)  # ttl 0 -> everything *completed* expires
    queued = tm.create_task("https://youtu.be/queued", "best")
    await tm.cleanup_expired()
    assert tm.get_task(queued.id) is not None
