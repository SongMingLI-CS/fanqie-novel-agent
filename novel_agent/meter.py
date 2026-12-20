"""One durable accounting row per writing attempt, scoped to the calling task."""
import time
from contextvars import ContextVar


# A client may be shared by workers or wrapped by the recording adapter.
# Only ordinary writing enters this scope. Separate repair jobs meter themselves.
active_meter = ContextVar("writing_meter", default=None)


class ReceiptError(RuntimeError):
    """A local accounting write must never trigger a transport retry."""


class WritingMeter:
    def __init__(self, service, job, stage, index):
        self.store = service.store
        self.job = job
        self.context = {
            "model": service.config.model, "prompt_version": service.prompts.version,
            "stage": stage or "chapter", "repair": bool(index),
        }
        self.uid = None

    def __enter__(self):
        self.begin()
        self.token = active_meter.set(self)
        return self

    def __exit__(self, kind, error, traceback):
        active_meter.reset(self.token)
        # A process exit, cancellation or lost receipt leaves the reservation
        # unresolved. Ordinary unexpected errors get a safe class name only.
        if isinstance(error, Exception) and not isinstance(error, ReceiptError):
            self.finish(type(error).__name__)

    def begin(self):
        if self.uid is None:
            self.uid = self.store.reserve_response(self.job, self.context)
            self.usage = {}
            self.known = False
            self.started = time.monotonic()

    def receive(self, usage):
        """Persist acknowledged counts even before parsing or the final stream marker."""
        if self.uid is None or not isinstance(usage, dict):
            return
        counts = ("input_tokens", "output_tokens", "usage_known")
        known = usage.get("usage_known", True) is True and all(
            type(usage.get(k)) is int and 0 <= usage[k] < 2**63 for k in counts[:2]
        )
        if self.known and not known:
            return
        self.known = known
        usage = {**usage, "usage_known": known}
        changed = any(self.usage.get(k) != usage.get(k) for k in counts)
        self.usage = usage
        if changed:
            self._write("", pending=True)

    def _write(self, error, *, pending=False):
        try:
            self.store.update_reserved_usage(self.uid, self.usage, error, pending=pending)
        except Exception as exc:
            raise ReceiptError("usage receipt could not be recorded") from exc

    def finish(self, error=""):
        if self.uid is None:
            return
        self.usage["duration_ms"] = round((time.monotonic() - self.started) * 1000)
        self._write(error)
        self.uid = None


def receive_usage(usage):
    meter = active_meter.get()
    if meter is not None:
        meter.receive(usage)
