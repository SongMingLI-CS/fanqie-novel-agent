import json
import logging
import time
from contextlib import contextmanager
from pathlib import Path

from .config import ConfigError, checked_job_config, normalize_stages
from .deepseek import (
    DeepSeekError,
    parse_output,
    response_summary,
    validate_chapter_output,
)
from .exporters import export_chapter
from .meter import ReceiptError, WritingMeter, receive_usage
from .prompts import PromptManager
from .resources import REFERENCE_FILES, reference_dir, resource_root
from .reviewer import review
from .stages import AgentPipeline, StageAbort

logger=logging.getLogger(__name__)


class NovelService:
    def __init__(self, store, client, config, root=None, async_client=None, events=None):
        self.store = store
        self.client = client
        self.async_client = async_client
        self.events = events
        self.config = config
        self.root = Path(root) if root else resource_root()
        self.prompts = PromptManager(self.root)
        self._delta_buf = ""
        self._delta_since = 0.0
        self._event_job = None

    # -- live event helpers ---------------------------------------------------

    def _emit(self, novel_id, run_id, event_type, payload=None):
        """Best-effort event publish; a failed event write never breaks generation."""
        if not self.events:
            return
        try:
            job = self._event_job
            if job and job["novel_id"] == novel_id:
                payload = {
                    **(payload or {}), "job_id": job["id"],
                    "attempt": job["attempts"], "generation": job["_generation"],
                }
            self.events.publish(novel_id, run_id, event_type, payload or {})
        except Exception:  # noqa: BLE001
            logger.debug("event publish failed type=%s", event_type)

    def _publish_delta(self, job, stage, text):
        if not self.events:
            return
        self._delta_buf += text
        now = time.monotonic()
        if len(self._delta_buf) >= 100 or (self._delta_buf and now - self._delta_since >= 0.3):
            self._flush_delta(job, stage)

    def _flush_delta(self, job, stage):
        if not self._delta_buf or not self.events:
            self._delta_buf = ""
            return
        self._emit(
            job["novel_id"], None, "llm.delta",
            {"chapter": job["chapter_number"], "stage": stage, "text": self._delta_buf},
        )
        self._delta_buf = ""
        self._delta_since = time.monotonic()

    def _publish_content(self, job, output):
        """Publish the validated prose so the console can type it out live."""
        if self.events and isinstance(output, dict) and output.get("content"):
            self._emit(
                job["novel_id"], None, "llm.text",
                {"chapter": job["chapter_number"], "text": output["content"]},
            )
    def context(self,nid,number):
        novel=self.store.get_novel(nid); recent=self.store.recent(nid,before=number); bible=self.compact_bible(novel['story_bible'])
        refs = reference_dir(self.root)
        skill = "\n".join((refs / name).read_text(encoding="utf-8") for name in REFERENCE_FILES)
        return novel,recent,bible,skill

    @staticmethod
    def compact_bible(bible, limit=14000):
        """Keep the prompt context bounded while retaining every native bible fact.

        Earlier versions whitelisted a fixed template key set, silently dropping
        the keys real novels actually use (``protagonist``, ``mainCharacters``,
        ``storyArcs``, ...) and injecting nulls that starved the model of
        role/arc context. Every top-level key now survives with bounded
        truncation; only an extreme over-budget bible degrades to a truncated
        facts blob flagged ``contextTruncated`` (a budget overflow, never a
        silent key filter).
        """
        if not isinstance(bible, dict):
            return {}

        def _bounded(value):
            if isinstance(value, list):
                return [_bounded(item) for item in value[:20]]
            if isinstance(value, dict):
                return {key: _bounded(child) for key, child in value.items()}
            if isinstance(value, str):
                return value[:2000]
            return value

        compact = {key: _bounded(value) for key, value in bible.items()}
        encoded = json.dumps(compact, ensure_ascii=False)
        return compact if len(encoded) <= limit else {'contextTruncated': True, 'facts': encoded[:max(0, limit - 100)]}

    def generate_foreshadowing(self, chapter, bible, invalid_marker, *, usage_id=None):
        """Ask the configured model for one grounded, structured open clue."""
        system = (
            "你是严谨的长篇小说设定编辑。只能根据给定的章节正文、审查标记和故事圣经，"
            "整理一个有依据、可在后文回收的伏笔；不要把猜测写成正文已经证实的事实。"
            "只返回 JSON 对象，字段必须为 key（简短且唯一的稳定标识）和 description（中文说明），"
            "不要返回 Markdown、代码围栏或其他字段。"
        )
        context = {
            "chapterNumber": chapter.get("number"),
            "chapterTitle": chapter.get("title", ""),
            "chapterGoal": chapter.get("goal", ""),
            "chapterSummary": chapter.get("summary", ""),
            "chapterContent": chapter.get("content", ""),
            "invalidResolvedMarker": invalid_marker,
            "storyBible": self.compact_bible(bible),
        }
        usage, error = {}, "request_failed"
        try:
            raw, usage = self.client.complete(
                system,
                "请基于以下真实章节与设定提出一条待回收伏笔。不要复制错误的‘已回收’标记，"
                "而要将它改写为适合在后续章节保持 OPEN 的清晰线索。\n\n"
                + json.dumps(context, ensure_ascii=False),
            )
            error = "invalid_foreshadowing"
            try:
                output = parse_output(raw)
            except DeepSeekError as exc:
                raise DeepSeekError("model returned invalid foreshadowing JSON", "invalid_foreshadowing") from exc
            if not isinstance(output, dict):
                raise DeepSeekError("model foreshadowing JSON must be an object", "invalid_foreshadowing")
            key = output.get("key")
            description = output.get("description")
            if not isinstance(key, str) or not key.strip() or len(key.strip()) > 120:
                raise DeepSeekError("model foreshadowing key must be 1 to 120 characters", "invalid_foreshadowing")
            if not isinstance(description, str) or not description.strip() or len(description.strip()) > 2000:
                raise DeepSeekError("model foreshadowing description must be 1 to 2000 characters", "invalid_foreshadowing")
            error = ""
            return {"key": key.strip(), "description": description.strip()}, usage
        finally:
            if usage_id is not None:
                self.store.record_repair_response(usage_id, usage or {}, error)

    def _begin(self, job):
        leased = self.store.start_execution(job, self.config.job_timeout)
        try:
            leased["_run_config"] = self._run_config(leased)
        except ConfigError as exc:
            # A pre-upgrade plan cannot be fixed by retrying the same input.
            self.store.fail_job(leased, str(exc), max_attempts=0)
            return None
        chapter = self.store.chapter(leased["novel_id"], leased["chapter_number"])
        leased["_draft"] = self.store._draft_id(chapter["id"])
        self._event_job = leased
        self._delta_buf = ""
        return leased

    def process(self, job):
        job = self._begin(job)
        if job is None:
            return False
        novel, recent, bible, skill = self.context(job['novel_id'], job['chapter_number'])
        job['_bible_version'] = novel['story_bible_version']
        self.store.set_generation_status(job, 'PLANNING')
        if novel['paused']:
            self.store.cancel_job(job["id"], expected=job)
            return False

        run_config = job["_run_config"]
        stages = run_config['stages']
        if stages:
            return AgentPipeline(self).run(
                job, stages, run_config['targetWords'], run_config['autoExportTxt'],
                novel, recent, bible, skill,
            )
        return self._compose(job, novel, recent, bible, skill, run_config['targetWords'], run_config['autoExportTxt'])

    def _run_config(self, job):
        """Resolve the per-run generation config from the job, else the env default."""
        cfg = checked_job_config(job.get("config"))
        stages = cfg["stages"] if "stages" in cfg else normalize_stages(self.config.agent_stages)
        try:
            target_words = int(cfg.get('targetWords') or 0)
        except (TypeError, ValueError):
            target_words = 0
        auto_export = bool(cfg.get('autoExportTxt', self.config.auto_export_txt))
        return {'stages': stages, 'targetWords': target_words, 'autoExportTxt': auto_export}

    @contextmanager
    def _writing_attempt(self, job, stage, index):
        try:
            with WritingMeter(self, job, stage, index) as meter:
                yield meter
        except ReceiptError as exc:
            # The provider may have processed this request. Require explicit
            # intervention instead of buying the same response automatically.
            self.store.fail_job(job, "usage_receipt_unconfirmed", max_attempts=0)
            raise StageAbort(False, "usage_receipt_unconfirmed") from exc

    def _observe(self, job, usage, stage, index, error=None, *, meter=None):
        response = {
            **usage,
            "model": usage.get("model", self.config.model),
            "prompt_version": self.prompts.version,
            "request_status": "failed" if error is not None else "succeeded",
            "error": error or "",
            "stage": stage or "chapter", "repair": bool(index),
            "usage_known": bool(usage.get("usage_known", True)) and all(
                type(usage.get(key)) is int and usage[key] >= 0
                for key in ("input_tokens", "output_tokens")
            ),
        }
        if meter is None:
            self.store.record_response(job, response)
        else:
            meter.finish((error or "response_error") if error is not None else "")
        return {**response, "_recorded": True}

    def complete_structured(self, job, system, user, validate, ctx, stage=None):
        first_failure = ""
        for index in range(2):
            self.store.check_claim(job)
            message = user if index == 0 else user + "\n" + self.prompts.render("repair", {})
            with self._writing_attempt(job, stage, index) as meter:
                usage, raw = {}, None
                try:
                    raw, usage = self.client.complete(system, message)
                    meter.receive(usage)
                    output = validate(parse_output(raw), ctx)
                except DeepSeekError as exc:
                    detail = str(exc)
                    if first_failure:
                        detail += "; first_response_summary=" + first_failure
                    self._observe(job, usage, stage, index, detail, meter=meter)
                    if raw is not None and index == 0:
                        first_failure = response_summary(raw)
                        continue
                    retry = self.store.fail_job(job, detail, 0 if index else self.config.max_job_attempts)
                    raise StageAbort(retry, detail) from exc
                result = self._observe(job, usage, stage, index, meter=meter)
            self.store.check_claim(job)
            return output, raw, result

    # -- streaming (async) entry point ---------------------------------------

    async def process_stream(self, job):
        """Async orchestrator mirroring :meth:`process`, publishing live events.

        Uses the configured async client so the worker can forward token deltas
        to the ``events`` table while DeepSeek is still generating.
        """
        if self.async_client is None:
            raise RuntimeError("NovelService is not configured with an async client")
        job = self._begin(job)
        if job is None:
            return False
        nid, number = job["novel_id"], job["chapter_number"]
        novel, recent, bible, skill = self.context(nid, number)
        job["_bible_version"] = novel["story_bible_version"]
        self.store.set_generation_status(job, "PLANNING")
        self._emit(nid, None, "chapter.status", {"chapter": number, "status": "PLANNING"})
        if novel["paused"]:
            self.store.cancel_job(job["id"], expected=job)
            self._emit(nid, None, "chapter.status", {"chapter": number, "status": "CANCELLED"})
            return False
        run_config = job["_run_config"]
        stages = run_config["stages"]
        if stages:
            return await AgentPipeline(self).run_async(
                job, stages, run_config["targetWords"], run_config["autoExportTxt"],
                novel, recent, bible, skill,
            )
        return await self._compose_stream(
            job, novel, recent, bible, skill,
            run_config["targetWords"], run_config["autoExportTxt"],
        )

    async def _stream_collect(self, job, system, user, stage):
        """Consume the async token stream, publishing throttled deltas."""
        parts = []
        usage = {}
        self._delta_buf = ""
        try:
            async for chunk in self.async_client.stream(system, user):
                if chunk["type"] == "delta":
                    parts.append(chunk["text"])
                    self._publish_delta(job, stage, chunk["text"])
                elif chunk["type"] == "usage":
                    usage = chunk["usage"]
                    receive_usage(usage)
            self._flush_delta(job, stage)
        finally:
            self._delta_buf = ""
        text = "".join(parts)
        if not text.strip():
            raise DeepSeekError("DeepSeek returned empty message.content", "empty_content")
        return text, usage

    async def complete_structured_async(self, job, system, user, validate, ctx, stage=None):
        first_failure = ""
        for index in range(2):
            self.store.check_claim(job)
            message = user if index == 0 else user + "\n" + self.prompts.render("repair", {})
            with self._writing_attempt(job, stage, index) as meter:
                usage, raw = {}, None
                try:
                    raw, usage = await self._stream_collect(job, system, message, stage)
                    output = validate(parse_output(raw), ctx)
                except DeepSeekError as exc:
                    detail = str(exc)
                    if first_failure:
                        detail += "; first_response_summary=" + first_failure
                    self._observe(job, usage, stage, index, detail, meter=meter)
                    if raw is not None and index == 0:
                        first_failure = response_summary(raw)
                        continue
                    retry = self.store.fail_job(job, detail, 0 if index else self.config.max_job_attempts)
                    raise StageAbort(retry, detail) from exc
                result = self._observe(job, usage, stage, index, meter=meter)
            self.store.check_claim(job)
            return output, raw, result

    async def _compose_stream(self, job, novel, recent, bible, skill, target_words, auto_export):
        system = self.prompts.system()
        request = self.prompts.render("request", {})
        prompt = json.dumps({
            "skill": skill,
            "storyBible": bible,
            "recentChapterSummaries": [x.get("summary", "") for x in recent],
            "chapterNumber": job["chapter_number"],
            "targetWords": target_words,
            "request": request,
        }, ensure_ascii=False)
        nid, number = job["novel_id"], job["chapter_number"]
        self.store.set_generation_status(job, "GENERATING")
        self._emit(nid, None, "chapter.status", {"chapter": number, "status": "GENERATING"})

        def _validate(value, _ctx):
            return validate_chapter_output(value, number)

        try:
            output, raw, usage = await self.complete_structured_async(
                job, system, prompt, _validate, None, stage="chapter"
            )
        except StageAbort:
            return False
        self._publish_content(job, output)
        return await self._finalize_stream(
            job, output, raw, usage, novel, recent, bible, target_words, auto_export
        )

    async def _finalize_stream(self, job, output, raw, usage, novel, recent, bible, target_words, auto_export):
        passed = self.finalize(
            job, output, raw, usage, novel, recent, bible, target_words, auto_export
        )
        chapter = self.store.chapter(job["novel_id"], job["chapter_number"])
        self._emit(job["novel_id"], None, "chapter.ready", {
            "chapter": job["chapter_number"],
            "status": chapter.get("status") if chapter else "FAILED",
            "passed": bool(passed),
        })
        return passed

    def _compose(self, job, novel, recent, bible, skill, target_words, auto_export):
        system = self.prompts.system()
        request = self.prompts.render('request', {})
        prompt = json.dumps({
            'skill': skill,
            'storyBible': bible,
            'recentChapterSummaries': [x.get('summary', '') for x in recent],
            'chapterNumber': job['chapter_number'],
            'targetWords': target_words,
            'request': request,
        }, ensure_ascii=False)
        self.store.set_generation_status(job, 'GENERATING')

        def _validate(value, _ctx):
            return validate_chapter_output(value, job['chapter_number'])

        try:
            output, raw, usage = self.complete_structured(job, system, prompt, _validate, None)
        except StageAbort:
            return False
        return self.finalize(
            job, output, raw, usage, novel, recent, bible,
            target_words, auto_export,
        )

    def finalize(self, job, output, raw, usage, novel, recent, bible, target_words, auto_export):
        nid, number = job['novel_id'], job['chapter_number']
        self.store.set_generation_status(job, 'REVIEWING')
        rules = bible.get('styleRules', {}) if isinstance(bible, dict) else {}
        default_target = rules.get('chapterLength', 0) if isinstance(rules, dict) else 0
        target = int(target_words) if target_words else (int(default_target) if isinstance(default_target, int) else 0)
        # Consistency checks run against the authoritative native bible (all keys,
        # untruncated) so registered native-schema characters and canon facts are
        # never misread because they happened to fall outside the prompt digest.
        result = review(output, novel['story_bible'], recent, target)
        result['targetWords'] = target
        result['bibleVersion'] = novel['story_bible_version']
        proposed = {
            'currentChapter': number,
            'stateChanges': output.get('stateChanges', []),
            'events': output.get('eventsIntroduced', []),
            'foreshadowingAdded': output.get('foreshadowingAdded', []),
            'foreshadowingResolved': output.get('foreshadowingResolved', []),
        }
        self.store.save_generation(job, output, raw, result, usage, proposed)
        if result['passed'] and auto_export:
            chapter = self.store.chapter(nid, number)
            try:
                path = export_chapter(chapter, novel, 'txt', self.config.data_dir / 'previews' / job['id'])
                logger.info('automatic draft txt exported chapter=%s path=%s', number, path)
            except OSError as exc:
                logger.warning(
                    'automatic draft txt export failed chapter=%s error=%s',
                    number, type(exc).__name__,
                )
        return result['passed']
