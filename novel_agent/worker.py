import asyncio
import logging
import signal
import threading
import time
import uuid
from contextlib import contextmanager
from concurrent.futures import ThreadPoolExecutor

from .config import Config
from .checkpoints import CheckpointRepository
from .deepseek import DeepSeekClient
from .envfile import load_env
from .events import EventRepository
from .llm import AsyncLLMClient
from .logutil import setup_logging
from .service import NovelService
from .store import Store

logger = logging.getLogger(__name__)


def _fail_crashed_job(store, service, job, exc):
    """Keep the job and its run consistent even if checkpoint/finalize crashes."""
    error = f"worker_crash:{type(exc).__name__}: {exc}"
    retry = store.fail_job(job, error, service.config.max_job_attempts)
    repo = CheckpointRepository(store, job)
    run = repo.find_run(job["id"])
    if run is not None:
        stage = run.get("current_stage")
        if stage and repo.stage_states(run["id"]).get(stage) == "RUNNING":
            repo.mark_stage_failed(run["id"], stage, error)
        # Completed checkpoints remain DONE so finalize can be retried without
        # paying for those model calls again.
        repo.mark_run_failed(run["id"], error, retry=retry)
        emit = getattr(service, "_emit", None)
        if emit:
            emit(job["novel_id"], run["id"], "agent.run", {
                "chapter": job["chapter_number"],
                "status": "PENDING" if retry else "FAILED", "error": error,
            })


@contextmanager
def _advertise(store):
    """Publish this worker's presence even while it is idle or generating."""
    name = uuid.uuid4().hex
    stop = threading.Event()

    def renew():
        try:
            while not stop.wait(15):
                try:
                    store.announce_worker(name)
                except Exception:
                    logger.warning("worker presence renewal failed")
        finally:
            store.release_thread()

    store.announce_worker(name)
    thread = threading.Thread(target=renew, daemon=True)
    try:
        thread.start()
        yield
    finally:
        stop.set()
        if thread.is_alive():
            thread.join()
        try:
            store.withdraw_worker(name)
        except Exception:
            logger.warning("worker presence will expire after shutdown")


@contextmanager
def _heartbeat(store, job, timeout):
    stop = threading.Event()

    def renew():
        try:
            while not stop.wait(max(0.1, timeout / 3)):
                try:
                    store.renew_job(job, timeout)
                except ValueError:
                    return
                except Exception:
                    logger.warning("job lease renewal failed job=%s", job["id"])
        finally:
            store.release_thread()

    thread = threading.Thread(target=renew, daemon=True)
    thread.start()
    try:
        yield
    finally:
        stop.set()
        thread.join(timeout=6)


def run_once(store, service):
    """Claim and process at most one job (crash-safe).

    Returns True when a job was claimed (regardless of pass/fail) so callers can
    distinguish "work happened" from "queue empty".

    Unexpected exceptions raised by ``service.process`` are caught here and the
    job is marked failed *immediately* (bounded by ``max_job_attempts`` with
    exponential backoff) instead of being left ``RUNNING`` until its lease
    expires. Without this, a single code-level crash would stall the chapter
    for up to ``NOVEL_JOB_TIMEOUT`` and then retry forever without ever
    advancing the attempt counter into a terminal ``FAILED`` state.
    """
    job = store.claim_job(service.config.job_timeout, max_attempts=service.config.max_job_attempts)
    if job is None:
        return False
    try:
        with _heartbeat(store, job, service.config.job_timeout):
            service.process(job)
    except Exception as exc:  # noqa: BLE001 - a bad job must not kill the daemon
        if str(exc) == "job_lease_lost":
            return True
        logger.exception(
            "job processing crashed job_id=%s chapter=%s novel=%s",
            job.get("id"), job.get("chapter_number"), job.get("novel_id"),
            extra={"fields": {"job_id": job.get("id"), "chapter": job.get("chapter_number")}},
        )
        try:
            _fail_crashed_job(store, service, job, exc)
        except Exception:  # noqa: BLE001 - never mask the original crash
            logger.exception("failed to mark crashed job job_id=%s", job.get("id"))
    return True


async def _run_claimed_stream(store, service, job):
    try:
        with _heartbeat(store, job, service.config.job_timeout):
            await service.process_stream(job)
    except Exception as exc:  # isolate a failed chapter from the worker loop
        if str(exc) == "job_lease_lost":
            return True
        logger.exception("job streaming crashed job_id=%s", job.get("id"))
        try:
            _fail_crashed_job(store, service, job, exc)
        except Exception:
            logger.exception("failed to mark crashed job job_id=%s", job.get("id"))
    return True


def run_once_stream(store, service):
    """The caller owns the injected service and client."""
    job = store.claim_job(service.config.job_timeout, max_attempts=service.config.max_job_attempts)
    if job is None:
        return False
    return asyncio.run(_run_claimed_stream(store, service, job))


async def _serve_claim(store, config, job):
    client = None
    try:
        client = AsyncLLMClient(config)
        service = NovelService(
            store, DeepSeekClient(config), config,
            async_client=client, events=EventRepository(store),
        )
        return await _run_claimed_stream(store, service, job)
    except Exception as exc:
        store.fail_job(job, "client_setup:" + type(exc).__name__, config.max_job_attempts)
        raise
    finally:
        if client is not None:
            try:
                await client.aclose()
            except Exception as exc:
                logger.warning("client cleanup failed type=%s", type(exc).__name__)


def _process_one_stream(config, db_path, shared_store=None):
    store = shared_store if shared_store is not None else Store(db_path)
    try:
        job = store.claim_job(config.job_timeout, max_attempts=config.max_job_attempts)
        if job is None:
            return False
        return asyncio.run(_serve_claim(store, config, job))
    finally:
        store.release_thread()


def main():
    load_env()  # .env is loaded before Config() so values are picked up.
    config = Config()  # raises ConfigError on malformed settings
    setup_logging(config.log_level, config.log_format)

    db_path = config.data_dir / "novel.sqlite3"
    max_workers = max(1, config.worker_concurrency)

    # Construct the schema once. Each polling thread owns a connection.
    store = Store(db_path)
    event_repo = EventRepository(store)
    event_repo.prune(config.event_ttl_days)
    next_prune = time.monotonic() + 3600

    stop = threading.Event()

    def _handle_signal(signum, frame):
        logger.info("received signal %s, draining worker", signum)
        stop.set()

    signal.signal(signal.SIGTERM, _handle_signal)
    signal.signal(signal.SIGINT, _handle_signal)
    if hasattr(signal, "SIGBREAK"):  # Windows console CTRL+BREAK -> graceful stop
        signal.signal(signal.SIGBREAK, _handle_signal)

    # Adaptive polling: spin quickly while work is available, but back off when
    # the queue is empty so a long-running daemon does not blind-poll / spin.
    idle_sleep = 1.0
    max_idle_sleep = 15.0
    logger.info(
        "novel agent worker started concurrency=%s once=%s data=%s",
        max_workers, config.worker_once, db_path,
    )
    try:
        with _advertise(store), ThreadPoolExecutor(max_workers=max_workers) as pool:
            while not stop.is_set():
                active = 0
                if time.monotonic() >= next_prune:
                    event_repo.prune(config.event_ttl_days)
                    next_prune = time.monotonic() + 3600
                futures = [pool.submit(_process_one_stream, config, db_path, store) for _ in range(max_workers)]
                for future in futures:
                    try:
                        if future.result():
                            active += 1
                    except Exception:  # noqa: BLE001 - a single bad task must not kill the daemon
                        logger.exception("worker task failed unexpectedly")

                if config.worker_once:
                    logger.info("worker once=true, exiting after one pass (active=%s)", active)
                    break
                if active:
                    idle_sleep = max(0.5, idle_sleep * 0.5)
                else:
                    idle_sleep = min(max_idle_sleep, idle_sleep * 2)
                # Event.wait (instead of time.sleep) makes SIGTERM interrupt promptly.
                stop.wait(idle_sleep)
    finally:
        store.close()
        logger.info("novel agent worker stopped")


if __name__ == "__main__":
    main()
