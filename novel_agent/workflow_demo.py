"""Offline fixture demo over real HTTP, worker, checkpoints, SSE and export.

No .env is loaded and no provider is called. Requires a fresh output directory
or one without novel.sqlite3, so it cannot reuse the application's live store.
"""
import argparse
import json
import logging
import time
import urllib.request
from pathlib import Path

from .config import Config
from .demo import DemoServer
from .events import EventRepository
from .replay import Recording, ReplayClient, default_recording
from .service import NovelService
from .store import Store
from .worker import run_once_stream


class _InterruptAfterOutline(ReplayClient):
    def _next(self, system, user):
        if len(self.calls) == 1:
            raise RuntimeError('offline demo: controlled interruption after outline')
        return super()._next(system, user)


def _read_sse(base, novel_id, since, through):
    frames = []
    with urllib.request.urlopen(
        f'{base}/api/events?novel_id={novel_id}&since={since}', timeout=5,
    ) as response:
        if response.headers.get_content_type() != 'text/event-stream':
            raise AssertionError('SSE response type mismatch')
        while not frames or frames[-1]['id'] < through:
            line = response.readline()
            if not line:
                raise AssertionError('SSE closed before the final event')
            if line.startswith(b'data:'):
                event = json.loads(line[5:])
                if event['id'] <= since:
                    raise AssertionError('SSE replay included an old event')
                frames.append(event)
    return frames


def run_demo(out_dir):
    out_dir = Path(out_dir).resolve()
    out_dir.mkdir(parents=True, exist_ok=True)
    db_path = out_dir / 'novel.sqlite3'
    # Exclusive reservation protects all pre-existing demo/live databases.
    with db_path.open('xb'):
        pass
    recording = default_recording()
    config = Config(data_dir=out_dir, host='127.0.0.1', port=0,
                    auth_token='', auto_export_txt=False,
                    agent_stages=recording.stages, max_job_attempts=3)
    api_store = Store(db_path)
    server = DemoServer(api_store, config)

    def api(path, payload=None):
        request = urllib.request.Request(
            server.base + path,
            data=None if payload is None else json.dumps(payload).encode('utf-8'),
            headers={'Content-Type': 'application/json'},
        )
        with urllib.request.urlopen(request, timeout=10) as response:
            return json.load(response)

    def worker_pass(client):
        # Reopen the persistent store for each worker attempt.
        worker_store = Store(db_path)
        try:
            service = NovelService(worker_store, client, config, async_client=client,
                                   events=EventRepository(worker_store))
            return run_once_stream(worker_store, service)
        finally:
            worker_store.close()

    try:
        novel = api('/api/novels', recording.novel)
        nid = novel['id']
        job = api(f'/api/novels/{nid}/chapters/generate', {
            'chapterNumber': 1,
            'config': {'stages': recording.stages, 'autoExportTxt': False},
        })
        first = _InterruptAfterOutline(recording)
        if not worker_pass(first):
            raise AssertionError('First worker did not claim the submitted job')
        interrupted = api(f'/api/novels/{nid}/runs/latest')['run']
        if interrupted['status'] != 'PENDING':
            raise AssertionError(f'Unexpected interruption state: {interrupted}')

        resumed = ReplayClient(Recording(recording.meta, recording.calls[1:]))
        deadline = time.monotonic() + 10
        while not worker_pass(resumed):
            if time.monotonic() >= deadline:
                raise TimeoutError('Retry did not become claimable')
            time.sleep(0.1)  # honor the real worker backoff, no SQL time override
        final_job = api(f'/api/jobs/{job["id"]}')
        final_run = api(f'/api/novels/{nid}/runs/latest')['run']
        if final_job['status'] != 'SUCCEEDED' or len(resumed.calls) != 2:
            raise AssertionError('Recovery did not reuse the completed outline')

        rows = EventRepository(api_store).read_since(nid, 0, limit=1000)
        frames = _read_sse(server.base, nid, 0, rows[-1]['id'])
        cursor = frames[len(frames) // 2]['id']
        resumed_frames = _read_sse(server.base, nid, cursor, frames[-1]['id'])
        expected = [event for event in frames if event['id'] > cursor]
        if resumed_frames != expected:
            raise AssertionError('SSE cursor replay differs from the original stream')
        chapter = api(f'/api/novels/{nid}/chapters')[0]
        review = api(f'/api/chapters/{chapter["id"]}/review', {})
        if not review['passed']:
            raise AssertionError(f'Fixture review failed: {review}')
        api(f'/api/chapters/{chapter["id"]}/approve', {})
        export = api(f'/api/chapters/{chapter["id"]}/export', {
            'novelId': nid, 'chapterNumber': 1, 'format': 'txt',
        })
        exported = api(f'/api/chapters/{chapter["id"]}')
        result = {
            'mode': 'offline_fixture',
            'description': 'Built-in deterministic prose; no live LLM request or real token measurement.',
            'database': str(db_path),
            'interruptedRun': interrupted,
            'firstCompletedModelCalls': len(first.calls),
            'resumedModelCalls': len(resumed.calls),
            'finalJob': final_job,
            'finalRun': final_run,
            'sseFrames': len(frames),
            'sseResumeVerified': True,
            'review': review,
            'chapterStatus': exported['status'],
            'exportPath': export['path'],
            'text': exported['content'],
        }
        (out_dir / 'events.json').write_text(json.dumps(frames, ensure_ascii=False, indent=2), encoding='utf-8')
        (out_dir / 'result.json').write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding='utf-8')
        return result
    finally:
        server.close()
        api_store.close()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--out-dir', required=True, help='directory without an existing novel.sqlite3')
    args = parser.parse_args()
    logging.basicConfig(level=logging.WARNING)
    result = run_demo(args.out_dir)
    print(json.dumps({key: result[key] for key in (
        'mode', 'database', 'resumedModelCalls', 'sseFrames',
        'sseResumeVerified', 'chapterStatus', 'exportPath',
    )}, ensure_ascii=False, indent=2))


if __name__ == '__main__':
    main()
