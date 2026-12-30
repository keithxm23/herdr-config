import fcntl
import json
import sqlite3
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "mods/session-archive"))
import agy_sessions


class AgySessionsTest(unittest.TestCase):
    def test_missing_directory_returns_empty(self):
        with tempfile.TemporaryDirectory() as tmp:
            self.assertEqual(agy_sessions.load_sessions(tmp), [])

    def test_loads_sqlite_annotations_history_and_presence_filters_subagents(self):
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp)
            agy_dir = home / ".gemini" / "antigravity-cli"
            (agy_dir / "annotations").mkdir(parents=True)
            (agy_dir / "presence").mkdir(parents=True)

            db_path = agy_dir / "conversation_summaries.db"
            conn = sqlite3.connect(db_path)
            conn.executescript(
                """
                CREATE TABLE conversation_summaries (
                    conversation_id TEXT PRIMARY KEY,
                    title TEXT NOT NULL DEFAULT '',
                    preview TEXT NOT NULL DEFAULT '',
                    last_modified_time TEXT NOT NULL DEFAULT '',
                    workspace_uris TEXT NOT NULL DEFAULT '[]',
                    non_top_level INTEGER NOT NULL DEFAULT 0,
                    parent_conversation_id TEXT NOT NULL DEFAULT '',
                    nesting_depth INTEGER NOT NULL DEFAULT 0,
                    spawner_conversation_id TEXT NOT NULL DEFAULT ''
                );
                CREATE TABLE conversation_parents (
                    conversation_id TEXT PRIMARY KEY,
                    parent_id TEXT NOT NULL DEFAULT ''
                );
                CREATE TABLE conversations_fts (
                    conversation_id TEXT,
                    archived INTEGER NOT NULL DEFAULT 0
                );
                """
            )
            rows = [
                ("main-1", "Summary title", "Preview", "2026-12-30 03:00:00+00:00",
                 json.dumps(["file:///work/my%20app"]), 0, "", 0, ""),
                ("archived-2", "Old task", "Preview", "2026-12-29 01:00:00+00:00",
                 json.dumps(["file:///work/other"]), 0, "", 0, ""),
                ("sub-1", "Child task", "Preview", "2026-12-30 04:00:00+00:00",
                 json.dumps(["file:///work/my%20app"]), 0, "main-1", 1, ""),
                ("sub-2", "Non top level", "Preview", "2026-12-30 04:00:00+00:00",
                 json.dumps(["file:///work/my%20app"]), 1, "", 0, ""),
                ("sub-3", "Parent table child", "Preview", "2026-12-30 04:00:00+00:00",
                 json.dumps(["file:///work/my%20app"]), 0, "", 0, ""),
            ]
            conn.executemany("INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)", rows)
            conn.execute("INSERT INTO conversation_parents VALUES ('sub-3', 'main-1')")
            conn.execute("INSERT INTO conversations_fts VALUES ('archived-2', 1)")
            conn.commit()
            conn.close()

            (agy_dir / "annotations" / "main-1.pbtxt").write_text(
                'title:"Renamed main session"  marked_as_unread:false\n', encoding="utf-8"
            )
            (agy_dir / "annotations" / "hist-3.pbtxt").write_text(
                'archived: true\n', encoding="utf-8"
            )

            history_lines = [
                {"conversationId": "hist-3", "workspace": "/work/from-history",
                 "display": "History fallback session", "timestamp": 1798596000000},
                {"conversationId": "sub-1", "workspace": "/work/my app",
                 "display": "Should stay filtered", "timestamp": 1798599000000},
            ]
            (agy_dir / "history.jsonl").write_text(
                "\n".join(json.dumps(item) for item in history_lines) + "\n", encoding="utf-8"
            )

            # Hold an exclusive flock on main-1's presence lock to simulate a live agy process.
            lock_active = agy_dir / "presence" / "main-1.lock"
            lock_idle = agy_dir / "presence" / "archived-2.lock"
            lock_active.touch()
            lock_idle.touch()
            with open(lock_active, "r+b") as locked_handle:
                fcntl.flock(locked_handle.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
                try:
                    sessions = agy_sessions.load_sessions(str(home))
                finally:
                    fcntl.flock(locked_handle.fileno(), fcntl.LOCK_UN)

            by_id = {s["resumeId"]: s for s in sessions}
            self.assertEqual(set(by_id.keys()), {"main-1", "archived-2", "hist-3"})

            self.assertEqual(by_id["main-1"]["source"], "antigravity")
            self.assertEqual(by_id["main-1"]["name"], "Renamed main session")
            self.assertEqual(by_id["main-1"]["cwd"], "/work/my app")
            self.assertTrue(by_id["main-1"]["active"])
            self.assertFalse(by_id["main-1"]["archived"])

            self.assertFalse(by_id["archived-2"]["active"])
            self.assertTrue(by_id["archived-2"]["archived"])
            self.assertEqual(by_id["archived-2"]["cwd"], "/work/other")

            self.assertEqual(by_id["hist-3"]["name"], "History fallback session")
            self.assertEqual(by_id["hist-3"]["cwd"], "/work/from-history")
            self.assertFalse(by_id["hist-3"]["active"])
            self.assertTrue(by_id["hist-3"]["archived"])

            # Sorted newest first.
            self.assertEqual([s["resumeId"] for s in sessions], ["main-1", "hist-3", "archived-2"])
