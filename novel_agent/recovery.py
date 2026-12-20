"""Portable offline transfer of an idle workspace and its delivery receipts.

Use only archives from trusted sources. SHA-256 checks detect a damaged or
incomplete copy, not a forged archive. No model or network service is used.
"""
import hashlib
import json
import os
import re
import shutil
import sqlite3
import tempfile
import time
import zipfile
import zlib
from contextlib import closing
from pathlib import Path

DB = "novel.sqlite3"
MANIFEST = "manifest.json"
BLOCK = 1024 * 1024


def _entries(conn):
    """Derive the only transferable files from verified successful receipts."""
    if conn.execute("SELECT 1 FROM jobs WHERE status IN ('RUNNING','PENDING') LIMIT 1").fetchone():
        raise ValueError("drain the writing queue before packing the workspace")
    if conn.execute("SELECT 1 FROM export_jobs WHERE status='PENDING' LIMIT 1").fetchone():
        raise ValueError("finish outstanding exports before packing the workspace")
    if conn.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='repair_usage'").fetchone():
        if conn.execute(
            "SELECT 1 FROM repair_usage WHERE application_status='pending' AND locked_until>? LIMIT 1",
            (time.time(),),
        ).fetchone():
            raise ValueError("finish active foreshadowing repairs before packing the workspace")
        conn.execute("UPDATE repair_usage SET application_status='unconfirmed' WHERE application_status='pending'")
    missing = conn.execute(
        "SELECT 1 FROM export_jobs j LEFT JOIN export_integrity i ON j.id=i.job_id "
        "WHERE j.status='SUCCEEDED' AND i.job_id IS NULL LIMIT 1"
    ).fetchone()
    if missing:
        raise ValueError("historical export has no integrity receipt; retain the original files")
    entries = {}
    seen = set()
    for kind, query in (
        ("chapters", "SELECT j.id,j.format,j.path,i.sha256,i.size FROM export_jobs j "
                     "JOIN export_integrity i ON j.id=i.job_id WHERE j.status='SUCCEEDED'"),
        ("books", "SELECT id,format,path,sha256,size FROM book_files"),
    ):
        for jid, fmt, path, sha, size in conn.execute(query):
            if (not isinstance(jid, str) or not re.fullmatch(r"[0-9a-f-]{36}", jid)
                    or jid in seen or fmt not in ("txt", "md", "json", "docx")
                    or not isinstance(path, str) or not isinstance(sha, str)
                    or not re.fullmatch("[0-9a-f]{64}", sha) or type(size) is not int or size < 0):
                raise ValueError("invalid delivery identity or checksum metadata")
            seen.add(jid)
            name = f"exports/{kind}/{jid}/document.{fmt}"
            entries[name] = (kind, jid, path, sha, size)
    return entries


def _copy(src, dest, maximum):
    size = 0
    digest = hashlib.sha256()
    while chunk := src.read(BLOCK):
        size += len(chunk)
        if size > maximum:
            raise ValueError("file exceeds its recorded size")
        digest.update(chunk)
        dest.write(chunk)
    if size != maximum:
        raise ValueError("file size differs from its receipt")
    return digest.hexdigest()


def _snapshot(database, staged, check):
    uri = database.resolve().as_uri() + "?mode=ro"
    with closing(sqlite3.connect(uri, uri=True)) as live, closing(sqlite3.connect(staged)) as db:
        live.backup(db)
        db.execute("PRAGMA trusted_schema=OFF")
        db.execute("PRAGMA journal_mode=DELETE")
        check(db)
        entries = _entries(db)
        # Restored processes must announce themselves. Never copy a live lease.
        db.execute("DELETE FROM worker_signals")
        db.execute("DELETE FROM generation_claims")
        db.commit()
        return entries


def pack(database, target, check):
    if target.exists() or target.is_symlink():
        raise ValueError("choose a new archive filename")
    if target.suffix.lower() != ".zip":
        raise ValueError("choose a .zip destination")
    root = database.resolve().parent
    target.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=target.parent, prefix=".novel-pack-") as tmp:
        staged = Path(tmp) / DB
        entries = _snapshot(database, staged, check)
        output = Path(tmp) / "packed.zip"
        records = {}
        with zipfile.ZipFile(output, "w", zipfile.ZIP_DEFLATED) as archive:
            size = staged.stat().st_size
            with staged.open("rb") as src, archive.open(DB, "w", force_zip64=True) as out:
                records[DB] = {"sha256": _copy(src, out, size), "bytes": size}
            for name, (kind, jid, recorded, expected, length) in entries.items():
                path = Path(recorded)
                if (not path.is_file() or path.is_symlink() or path.suffix != Path(name).suffix
                        or path.resolve().parent != root / "exports" / kind / jid):
                    raise ValueError("missing or misplaced delivery; no archive created")
                with path.open("rb") as src, archive.open(name, "w", force_zip64=True) as out:
                    if _copy(src, out, length) != expected:
                        raise ValueError("delivery checksum mismatch")
                records[name] = {"sha256": expected, "bytes": length}
            data = json.dumps({"format": 1, "files": records}, sort_keys=True).encode("utf8")
            if len(data) > 32 * 1024 * 1024:
                raise ValueError("workspace manifest exceeds 32 MiB")
            archive.writestr(MANIFEST, data)
        with output.open("rb+") as stream:
            os.fsync(stream.fileno())
        os.link(output, target)
    return len(entries)


def _manifest(bundle):
    names = bundle.namelist()
    if (len(set(names)) != len(names) or MANIFEST not in names or DB not in names
            or bundle.getinfo(MANIFEST).file_size > 32 * 1024 * 1024):
        raise ValueError("missing or duplicate archive entries")
    meta = json.loads(bundle.read(MANIFEST))
    if not isinstance(meta, dict) or meta.get("format") != 1:
        raise ValueError("unsupported workspace archive")
    records = meta.get("files")
    if not isinstance(records, dict) or set(records) != set(names) - {MANIFEST}:
        raise ValueError("archive does not match manifest")
    for name, row in records.items():
        info = bundle.getinfo(name)
        if (not isinstance(row, dict) or info.orig_filename != name or info.is_dir()
                or type(row.get("bytes")) is not int or info.file_size != row["bytes"]
                or not isinstance(row.get("sha256"), str) or not re.fullmatch("[0-9a-f]{64}", row["sha256"])):
            raise ValueError("invalid manifest entry")
    return records


def _recover(bundle, stage, dest, check):
    records = _manifest(bundle)
    if sum(row["bytes"] for row in records.values()) > shutil.disk_usage(stage).free:
        raise ValueError("not enough temporary disk space")

    def unpack(name, row):
        # All destinations are locally derived from normalized receipts.
        path = stage / name
        path.parent.mkdir(parents=True, exist_ok=True)
        with bundle.open(name) as src, path.open("xb") as out:
            if _copy(src, out, row["bytes"]) != row["sha256"]:
                raise ValueError("archive checksum mismatch")
            out.flush()
            os.fsync(out.fileno())

    unpack(DB, records[DB])
    with closing(sqlite3.connect(stage / DB)) as db:
        db.execute("PRAGMA trusted_schema=OFF")
        check(db)
        entries = _entries(db)
        if set(entries) != set(records) - {DB}:
            raise ValueError("delivery list does not match the backup database")
        with db:
            db.execute("DELETE FROM worker_signals")
            db.execute("DELETE FROM generation_claims")
            for name, (kind, jid, _, sha, size) in entries.items():
                if records[name] != {"sha256": sha, "bytes": size}:
                    raise ValueError("receipt differs from archive metadata")
                unpack(name, records[name])
                if dest is not None:
                    query = ("UPDATE book_files SET path=? WHERE id=?" if kind == "books"
                             else "UPDATE export_jobs SET path=? WHERE id=?")
                    if db.execute(query, (str(dest / name), jid)).rowcount != 1:
                        raise ValueError("receipt could not be relocated")
        check(db)
    return len(entries)


def recover(source, dest, check):
    if dest is not None:
        if dest.exists() or dest.is_symlink() or not dest.parent.is_dir():
            raise ValueError("choose a new workspace under an existing parent folder")
        dest = dest.resolve()
    with tempfile.TemporaryDirectory(dir=dest.parent if dest else None, prefix=".novel-verify-") as tmp:
        stage = Path(tmp) / "data"
        stage.mkdir()
        with zipfile.ZipFile(source) as bundle:
            count = _recover(bundle, stage, dest, check)
        if dest is not None:
            if dest.exists() or dest.is_symlink():
                raise ValueError("workspace destination is no longer empty")
            stage.rename(dest)
    return count


def run(args, check):
    try:
        if args.command == "pack":
            count = pack(Path(args.db).expanduser(), Path(args.out).expanduser(), check)
        else:
            dest = Path(args.to).expanduser() if args.command == "restore" else None
            count = recover(Path(args.archive).expanduser(), dest, check)
    except ValueError as exc:
        raise SystemExit("workspace archive rejected: " + str(exc)) from exc
    except (OSError, RuntimeError, EOFError, sqlite3.Error, zipfile.BadZipFile, zlib.error) as exc:
        raise SystemExit("workspace operation failed; check files, permissions and SQLite schema") from exc
    print(json.dumps({"status": "ok", "deliveries": count, "command": args.command}))
