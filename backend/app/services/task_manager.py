import os
import threading
import time
import uuid
from dataclasses import dataclass, field
from typing import Optional


@dataclass
class Task:
    id: str
    url: str
    format: str
    status: str = "queued"
    progress: float = 0.0
    filename: Optional[str] = None
    file_path: Optional[str] = None
    download_url: Optional[str] = None
    error: Optional[str] = None
    created_at: float = field(default_factory=time.time)
    completed_at: Optional[float] = None


class TaskManager:
    def __init__(self, ttl_minutes: int = 30):
        self._tasks: dict[str, Task] = {}
        self._ttl_seconds = ttl_minutes * 60
        # threading.Lock (not asyncio.Lock): update_task is called from yt-dlp's
        # progress hook, which runs in a run_in_executor worker thread and
        # therefore cannot `await`. A threading.Lock is safe to acquire from
        # both that worker thread and the event-loop coroutines.
        self._lock = threading.Lock()

    def create_task(self, url: str, fmt: str) -> Task:
        task = Task(id=str(uuid.uuid4()), url=url, format=fmt)
        with self._lock:
            self._tasks[task.id] = task
        return task

    def get_task(self, task_id: str) -> Optional[Task]:
        with self._lock:
            return self._tasks.get(task_id)

    def update_task(self, task_id: str, **kwargs):
        with self._lock:
            task = self._tasks.get(task_id)
            if task:
                for k, v in kwargs.items():
                    setattr(task, k, v)
                if kwargs.get("status") in ("completed", "failed"):
                    task.completed_at = time.time()

    async def cleanup_expired(self):
        now = time.time()
        # Snapshot under the lock so a concurrent update_task in a worker thread
        # cannot mutate the dict mid-iteration ("dictionary changed size").
        with self._lock:
            expired = [
                tid
                for tid, t in list(self._tasks.items())
                if t.completed_at and (now - t.completed_at) > self._ttl_seconds
            ]
            removed = [self._tasks.pop(tid, None) for tid in expired]

        # File I/O happens outside the lock — unlink() can block.
        for task in removed:
            if task and task.file_path:
                try:
                    os.unlink(task.file_path)
                except OSError:
                    pass
