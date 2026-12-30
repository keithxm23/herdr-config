#!/usr/bin/env python3
import argparse
from datetime import datetime, timezone
import fcntl
import json
import os
from pathlib import Path
import re
import sqlite3
import sys
from urllib.parse import unquote, urlparse


def uri_to_path(uri):
    if not isinstance(uri, str) or not uri:
        return None
    if uri.startswith("file://"):
        parsed = urlparse(uri)
        path = unquote(parsed.path or "")
        if re.match(r"^/[A-Za-z]:/", path):
            path = path[1:]
        if parsed.netloc:
            return f"//{parsed.netloc}{path}"
        return path or None
    return uri


def parse_timestamp(value):
    if value is None or value == "":
        return None
    if isinstance(value, (int, float)):
        secs = value / 1000.0 if value > 1e11 else float(value)
        return datetime.fromtimestamp(secs, tz=timezone.utc).isoformat().replace("+00:00", "Z")
    text = str(value).strip()
    if not text:
        return None
    try:
        dt = datetime.fromisoformat(text.replace("Z", "+00:00"))
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")
    except ValueError:
        return None


def read_annotation(agy_dir, conv_id):
    path = Path(agy_dir) / "annotations" / f"{conv_id}.pbtxt"
    if not path.is_file():
        return {}
    try:
        text = path.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return {}
    info = {}
    if re.search(r"\barchived\s*:\s*true\b", text):
        info["archived"] = True
    match = re.search(r'\btitle\s*:\s*"((?:[^"\\]|\\.)*)"', text)
    if match:
        try:
            info["title"] = json.loads(f'"{match.group(1)}"').strip()
        except ValueError:
            info["title"] = match.group(1).strip()
    return info


def is_active(agy_dir, conv_id):
    lock_path = Path(agy_dir) / "presence" / f"{conv_id}.lock"
    if not lock_path.is_file():
        return False
    try:
        with open(lock_path, "rb") as handle:
            try:
                fcntl.flock(handle.fileno(), fcntl.LOCK_SH | fcntl.LOCK_NB)
            except BlockingIOError:
                return True
            fcntl.flock(handle.fileno(), fcntl.LOCK_UN)
            return False
    except OSError:
        return False


def trim_name(value):
    text = " ".join(str(value or "").split()).strip()
    if len(text) > 240:
        return text[:237] + "..."
    return text or None


def load_sessions(home, limit=500):
    agy_dir = Path(home) / ".gemini" / "antigravity-cli"
    if not agy_dir.is_dir():
        return []

    by_id = {}
    subagents = set()
    archived_fts = set()

    db_path = agy_dir / "conversation_summaries.db"
    if db_path.is_file():
        conn = None
        try:
            conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True, timeout=5.0)
            conn.row_factory = sqlite3.Row
            tables = {
                row[0]
                for row in conn.execute("SELECT name FROM sqlite_master WHERE type='table'")
            }
            if "conversation_parents" in tables:
                for row in conn.execute("SELECT conversation_id FROM conversation_parents"):
                    if row[0]:
                        subagents.add(row[0])
            if "conversations_fts" in tables:
                try:
                    for row in conn.execute(
                        "SELECT DISTINCT conversation_id FROM conversations_fts WHERE archived = 1"
                    ):
                        if row[0]:
                            archived_fts.add(row[0])
                except sqlite3.DatabaseError:
                    pass
            if "conversation_summaries" in tables:
                cols = {
                    row[1]
                    for row in conn.execute("PRAGMA table_info(conversation_summaries)")
                }
                select_cols = [
                    "conversation_id",
                    "title" if "title" in cols else "'' AS title",
                    "preview" if "preview" in cols else "'' AS preview",
                    "last_modified_time" if "last_modified_time" in cols else "'' AS last_modified_time",
                    "workspace_uris" if "workspace_uris" in cols else "'[]' AS workspace_uris",
                    "non_top_level" if "non_top_level" in cols else "0 AS non_top_level",
                    "parent_conversation_id" if "parent_conversation_id" in cols else "'' AS parent_conversation_id",
                    "nesting_depth" if "nesting_depth" in cols else "0 AS nesting_depth",
                    "spawner_conversation_id" if "spawner_conversation_id" in cols else "'' AS spawner_conversation_id",
                ]
                query = f"SELECT {', '.join(select_cols)} FROM conversation_summaries"
                for row in conn.execute(query):
                    conv_id = row["conversation_id"]
                    if not conv_id:
                        continue
                    is_sub = bool(
                        row["non_top_level"]
                        or row["parent_conversation_id"]
                        or row["spawner_conversation_id"]
                        or (row["nesting_depth"] or 0) > 0
                        or conv_id in subagents
                    )
                    if is_sub:
                        subagents.add(conv_id)
                        continue
                    cwd = None
                    try:
                        uris = json.loads(row["workspace_uris"] or "[]")
                        if isinstance(uris, list):
                            for uri in uris:
                                candidate = uri_to_path(uri)
                                if candidate:
                                    cwd = candidate
                                    break
                    except ValueError:
                        pass
                    ann = read_annotation(agy_dir, conv_id)
                    name = trim_name(ann.get("title") or row["title"] or row["preview"])
                    modified = parse_timestamp(row["last_modified_time"])
                    by_id[conv_id] = {
                        "source": "antigravity",
                        "archived": bool(ann.get("archived") or conv_id in archived_fts),
                        "active": is_active(agy_dir, conv_id),
                        "resumeId": conv_id,
                        "taskId": None,
                        "name": name or conv_id,
                        "createdAt": None,
                        "modifiedAt": modified,
                        "cwd": cwd,
                        "repository": None,
                        "branch": None,
                    }
        except sqlite3.DatabaseError:
            pass
        finally:
            if conn is not None:
                conn.close()

    history_path = agy_dir / "history.jsonl"
    if history_path.is_file():
        try:
            with open(history_path, encoding="utf-8", errors="replace") as stream:
                for line in stream:
                    try:
                        event = json.loads(line)
                    except ValueError:
                        continue
                    conv_id = event.get("conversationId")
                    if not isinstance(conv_id, str) or not conv_id or conv_id in subagents:
                        continue
                    cwd = uri_to_path(event.get("workspace"))
                    modified = parse_timestamp(event.get("timestamp"))
                    display = trim_name(event.get("display"))
                    existing = by_id.get(conv_id)
                    if existing is None:
                        ann = read_annotation(agy_dir, conv_id)
                        by_id[conv_id] = {
                            "source": "antigravity",
                            "archived": bool(ann.get("archived") or conv_id in archived_fts),
                            "active": is_active(agy_dir, conv_id),
                            "resumeId": conv_id,
                            "taskId": None,
                            "name": trim_name(ann.get("title")) or display or conv_id,
                            "createdAt": None,
                            "modifiedAt": modified,
                            "cwd": cwd,
                            "repository": None,
                            "branch": None,
                        }
                    else:
                        if not existing["cwd"] and cwd:
                            existing["cwd"] = cwd
                        if existing["name"] == conv_id and display:
                            existing["name"] = display
                        if modified and (not existing["modifiedAt"] or modified > existing["modifiedAt"]):
                            existing["modifiedAt"] = modified
        except OSError:
            pass

    sessions = sorted(
        by_id.values(),
        key=lambda session: session.get("modifiedAt") or "",
        reverse=True,
    )
    if limit and limit > 0:
        sessions = sessions[:limit]
    return sessions


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--home", default=os.path.expanduser("~"))
    parser.add_argument("--limit", type=int, default=500)
    args = parser.parse_args()
    json.dump({"sessions": load_sessions(args.home, args.limit)}, sys.stdout)


if __name__ == "__main__":
    main()
