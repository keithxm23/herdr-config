import json
import os
import stat
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "skills/agent-handoff/scripts"))
import handoff


class HandoffTest(unittest.TestCase):
    @patch("handoff.shutil.which", return_value=True)
    @patch("handoff.subprocess.check_output")
    @patch("handoff.subprocess.run")
    @patch("handoff.hc")
    def test_launch(self, hc, run, window, which):
        hc.return_value = {"labels": {"herdr.space": "s"}, "created_ms": 42,
                           "status": {"app": "claude-code", "state": "idle"}}
        window.return_value = json.dumps({"spaces": [{"id": "s", "tabs": [{"terminals": [
            {"terminal": "t2", "pane": "other"}, {"terminal": "t1", "pane": "parent"}]}]}]})
        run.return_value = SimpleNamespace(returncode=0, stdout='{"terminal":"t3"}')
        worker_prompt = (
            "You are worker demo for Herdr t1. Stay within the task below. Do not delegate. "
            "On completion or blockage, automatically submit one report using the following "
            "command with a quoted heredoc on stdin (request local Herdr access if needed): "
            f'python3 "{Path(handoff.__file__).absolute()}" send --back --wait-idle 15 --queue\n'
            "Include your name, status, changes, checks and results, deviations and open issues. "
            "Ask the parent to independently review and recommend next steps. "
            'If the command returns status "queued", report that delivery is queued for '
            "when the parent is idle and do not resend. "
            "If delivery fails, display the report here. Never resend uncertain delivery.\n\n"
            "check files"
        )
        cases = [
            ("worker", [], ["--no-daemon"]),
            ("worker", ["--model", "example-model", "--effort", "xhigh"],
             ["--no-daemon", "--model", "example-model", "-c", 'model_reasoning_effort="xhigh"']),
            ("worker", ["--model", "example-model"], ["--no-daemon", "--model", "example-model"]),
            ("worker", ["--effort", "low"], ["--no-daemon", "-c", 'model_reasoning_effort="low"']),
            ("new", ["codex"], ["--no-daemon"]),
            ("new", [], []),
            ("new", ["agy", "--effort", "high"], ["--effort", "high", "-i"]),
            ("new", ["antigravity"], ["-i"]),
        ]
        for action, options, expected_overrides in cases:
            with self.subTest(action=action, options=options):
                run.reset_mock()
                argv = ["handoff", action, *options, "--name", "demo"]
                with patch.object(sys, "argv", argv), \
                        patch.dict("os.environ", HC_TERMINAL_ID="t1"), \
                        patch("sys.stdin.read", return_value="check files"):
                    self.assertEqual(handoff.main()["address"], "t3")
                hc.assert_called_with("label", "t3", "handoff.origin=t1:42", "handoff.name=demo")
                command = run.call_args_list[0].args[0]
                request = json.loads(command[-1])
                if action == "worker":
                    self.assertEqual(command[2], "pane.split")
                    self.assertEqual(request["direction"], "right")
                    self.assertEqual(request["pane"], "parent")
                    self.assertEqual(request["argv"], [
                        "codex", *expected_overrides, "--cd", os.getcwd(), worker_prompt])
                    self.assertEqual(run.call_args.args[0][-1], "parent")
                else:
                    self.assertEqual(command[2], "tab.new")
                    expected_provider = handoff.APP_TO_PROVIDER.get(options[0], options[0]) if options else "claude"
                    self.assertEqual(request["argv"], [
                        expected_provider, *expected_overrides,
                        "Handoff from Herdr t1. Use agent-handoff send --back "
                        "only when asked to return results.\n\ncheck files"])

    @patch("handoff.shutil.which", return_value=True)
    @patch("handoff.subprocess.run")
    @patch("handoff.hc")
    def test_antigravity_launch_list_and_return(self, hc, run, which):
        # Default provider detection from an Antigravity parent launches agy -i.
        hc.return_value = {"labels": {"herdr.space": "s"}, "created_ms": 42,
                           "status": {"app": "antigravity", "state": "done"}}
        run.return_value = SimpleNamespace(returncode=0, stdout='{"terminal":"t4"}')
        with patch.object(sys, "argv", ["handoff", "new", "--name", "review-plan"]), \
                patch.dict("os.environ", HC_TERMINAL_ID="t1t"), \
                patch("sys.stdin.read", return_value="review this"):
            self.assertEqual(handoff.main()["address"], "t4")
        request = json.loads(run.call_args_list[0].args[0][-1])
        self.assertEqual(request["argv"], [
            "agy", "-i",
            "Handoff from Herdr t1t. Use agent-handoff send --back "
            "only when asked to return results.\n\nreview this",
        ])

        # list includes live Antigravity sessions.
        hc.reset_mock()
        hc.side_effect = [
            {"terminals": [
                {"address": "t1t", "agent": "antigravity", "state": "live"},
                {"address": "t6", "agent": "zsh", "state": "live"},
            ]},
            {"name": None, "title": "Antigravity CLI", "labels": {}},
        ]
        listed = list(handoff.sessions())
        self.assertEqual(len(listed), 1)
        self.assertEqual(listed[0]["address"], "t1t")

        # Returning to an Antigravity parent in "done" state delivers directly without --if idle.
        hc.reset_mock()
        hc.side_effect = [
            {"labels": {"handoff.origin": "t1t:42"}},
            {"address": "t1t", "state": "live", "created_ms": 42,
             "status": {"app": "antigravity", "state": "done"}},
            {"turn": 6, "started": True},
        ]
        result = handoff.send(SimpleNamespace(back=True, wait_idle=0), "t1w", "review complete")
        self.assertEqual(result["status"], "sent")
        self.assertEqual(result["destination"], "t1t")
        hc.assert_called_with("send", "t1t", "--", "Agent handoff:\nreview complete")

    @patch("handoff.time.sleep")
    @patch("handoff.hc")
    def test_return_direct_and_retryable_status_mismatch(self, hc, sleep):
        origin = {"labels": {"handoff.origin": "t1:42"}}

        def parent(state, created=42, app="codex"):
            return {"address": "t1", "state": "live", "created_ms": created,
                    "status": {"app": app, "state": state}}

        args = SimpleNamespace(back=True, wait_idle=120)
        hc.side_effect = [origin, parent("working"), parent("idle"), {"turn": 2}]
        result = handoff.send(args, "t3", "done")
        self.assertEqual(result["status"], "sent")
        hc.assert_called_with("send", "--if", "idle", "t1", "--", "Agent handoff:\ndone")

        # Parent in "done" state (and claude-code app) delivers without --if idle.
        hc.reset_mock()
        hc.side_effect = [origin, parent("done", app="claude-code"), {"turn": 3}]
        result = handoff.send(SimpleNamespace(back=True, wait_idle=0), "t3", "done")
        self.assertEqual(result["status"], "sent")
        hc.assert_called_with("send", "t1", "--", "Agent handoff:\ndone")

        # Retryable status_mismatch on send retries within wait_idle and succeeds.
        hc.reset_mock()
        hc.side_effect = [
            origin,
            parent("idle"),
            handoff.HcError(10, kind="status_mismatch", message="status mismatch"),
            parent("working"),
            parent("idle"),
            {"turn": 4},
        ]
        result = handoff.send(SimpleNamespace(back=True, wait_idle=120), "t3", "done")
        self.assertEqual(result["status"], "sent")

        # Uncertain error never retries.
        hc.reset_mock()
        hc.side_effect = [
            origin,
            parent("idle"),
            handoff.HcError(1, message="socket closed"),
        ]
        with self.assertRaises(SystemExit) as ctx:
            handoff.send(SimpleNamespace(back=True, wait_idle=120), "t3", "done")
        self.assertIn("socket closed", str(ctx.exception))

        # Without --queue and wait_idle=0, origin_changed/blocked/working fail immediately.
        for dest in (parent("idle", 43), parent("blocked"), parent("working")):
            hc.side_effect = [origin, dest]
            with self.assertRaises(SystemExit):
                handoff.send(SimpleNamespace(back=True, wait_idle=0), "t3", "done")

    @patch("handoff.spawn_flusher")
    @patch("handoff.time.sleep")
    @patch("handoff.hc")
    def test_send_queues_when_busy_dedups_and_preserves_fifo(self, hc, sleep, spawn):
        with tempfile.TemporaryDirectory() as tmp:
            origin = {"labels": {"handoff.origin": "t13:42"}}

            def parent(state):
                return {"address": "t13", "state": "live", "created_ms": 42,
                        "status": {"app": "codex", "state": state}}

            # Worker 1 finds parent busy -> queues and spawns flusher.
            hc.side_effect = [origin, parent("working")]
            args = SimpleNamespace(back=True, wait_idle=0, queue=True, state_dir=tmp)
            first = handoff.send(args, "t14", "archive-guard report")
            self.assertEqual(first["status"], "queued")
            self.assertEqual(first["destination"], "t13")
            self.assertEqual(first["pending"], 1)
            self.assertFalse(first["deduplicated"])
            spawn.assert_called_once_with("t13", "42", Path(tmp))

            # Duplicate send from same worker deduplicates instead of double-queuing.
            hc.side_effect = [origin, parent("working")]
            dup = handoff.send(args, "t14", "archive-guard report")
            self.assertEqual(dup["status"], "queued")
            self.assertEqual(dup["queue_id"], first["queue_id"])
            self.assertEqual(dup["pending"], 1)
            self.assertTrue(dup["deduplicated"])

            # Worker 2 arrives while Worker 1's report is still queued -> queues behind it even if parent looks idle.
            hc.side_effect = [origin, parent("idle")]
            second = handoff.send(args, "t15", "second worker report")
            self.assertEqual(second["status"], "queued")
            self.assertEqual(second["pending"], 2)
            self.assertFalse(second["deduplicated"])

            # queue subcommand shows both pending items in FIFO order.
            listing = handoff.list_queue(SimpleNamespace(to="t13", state_dir=tmp))
            self.assertEqual([e["sender"] for e in listing["pending"]], ["t14", "t15"])
            self.assertEqual(listing["failed"], [])

            # flush subcommand kicks a flusher when none is currently holding the lock.
            spawn.reset_mock()
            flushed = handoff.kick_flushers(SimpleNamespace(to="t13", state_dir=tmp))
            self.assertEqual(flushed["started"], [{"destination": "t13", "pending": 2}])
            spawn.assert_called_once_with("t13", "42", Path(tmp))

    @patch("handoff.time.sleep")
    @patch("handoff.hc")
    def test_flush_queue_fifo_retries_and_preserves_sender(self, hc, sleep):
        with tempfile.TemporaryDirectory() as tmp:
            with patch("handoff.spawn_flusher"):
                handoff.enqueue_report(Path(tmp), "t13", "42", "t14", "report one")
                handoff.enqueue_report(Path(tmp), "t13", "42", "t15", "report two")

            def parent(state, turn=1):
                return {"address": "t13", "state": "live", "created_ms": 42, "turn": turn,
                        "status": {"app": "codex", "state": state}}

            sent_calls = []
            responses = iter([
                parent("working", 1),
                parent("blocked", 1),
                parent("idle", 1),
                handoff.HcError(10, kind="status_mismatch", message="busy again"),
                parent("idle", 1),
                {"turn": 2, "started": True},
                parent("working", 2),
                parent("done", 2),
                {"turn": 3, "started": True},
            ])

            def fake_hc(*args, env=None):
                if args[0] == "send":
                    sent_calls.append((args, env.get("HC_TERMINAL_ID") if env else None))
                nxt = next(responses)
                if isinstance(nxt, Exception):
                    raise nxt
                return nxt

            hc.side_effect = fake_hc
            handoff.flush_queue("t13", "42", tmp)

            self.assertEqual(len(sent_calls), 3)
            self.assertEqual(sent_calls[0][0], ("send", "--if", "idle", "t13", "--", "Agent handoff:\nreport one"))
            self.assertEqual(sent_calls[0][1], "t14")
            self.assertEqual(sent_calls[1][0], ("send", "--if", "idle", "t13", "--", "Agent handoff:\nreport one"))
            self.assertEqual(sent_calls[1][1], "t14")
            self.assertEqual(sent_calls[2][0], ("send", "t13", "--", "Agent handoff:\nreport two"))
            self.assertEqual(sent_calls[2][1], "t15")

            listing = handoff.list_queue(SimpleNamespace(to=None, state_dir=tmp))
            self.assertEqual(listing["pending"], [])
            self.assertEqual(listing["failed"], [])

    @patch("handoff.time.sleep")
    @patch("handoff.hc")
    def test_flush_queue_fails_when_parent_gone_or_uncertain_error(self, hc, sleep):
        with tempfile.TemporaryDirectory() as tmp:
            with patch("handoff.spawn_flusher"):
                handoff.enqueue_report(Path(tmp), "t13", "42", "t14", "report one")
                handoff.enqueue_report(Path(tmp), "t13", "42", "t15", "report two")

            # Parent finished -> both reports move to failed/.
            hc.return_value = {"address": "t13", "state": "finished", "created_ms": 42, "status": None}
            handoff.flush_queue("t13", "42", tmp)
            listing = handoff.list_queue(SimpleNamespace(to="t13", state_dir=tmp))
            self.assertEqual(listing["pending"], [])
            self.assertEqual(len(listing["failed"]), 2)
            self.assertTrue(all("no longer available" in item["error"] for item in listing["failed"]))

        with tempfile.TemporaryDirectory() as tmp:
            with patch("handoff.spawn_flusher"):
                handoff.enqueue_report(Path(tmp), "t13", "42", "t14", "uncertain report")

            hc.side_effect = [
                {"address": "t13", "state": "live", "created_ms": 42, "turn": 1,
                 "status": {"app": "codex", "state": "idle"}},
                handoff.HcError(1, message="broken pipe"),
            ]
            handoff.flush_queue("t13", "42", tmp)
            listing = handoff.list_queue(SimpleNamespace(to="t13", state_dir=tmp))
            self.assertEqual(listing["pending"], [])
            self.assertEqual(len(listing["failed"]), 1)
            self.assertIn("broken pipe", listing["failed"][0]["error"])

    @patch("handoff.subprocess.run")
    def test_hc_parses_structured_stderr_errors(self, run):
        run.return_value = SimpleNamespace(
            returncode=10,
            stdout="",
            stderr=json.dumps({"error": {"kind": "status_mismatch", "message": "not idle", "hint": "wait"}}),
        )
        with self.assertRaises(handoff.HcError) as ctx:
            handoff.hc("send", "--if", "idle", "t13", "--", "hi")
        self.assertEqual(ctx.exception.returncode, 10)
        self.assertEqual(ctx.exception.kind, "status_mismatch")
        self.assertEqual(ctx.exception.message, "not idle")
        self.assertEqual(ctx.exception.hint, "wait")

    def test_detached_flusher_end_to_end(self):
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            bin_dir = tmp_path / "bin"
            bin_dir.mkdir()
            state_dir = tmp_path / "state"
            parent_state_file = tmp_path / "parent_state.txt"
            delivered_file = tmp_path / "delivered.jsonl"
            parent_state_file.write_text("working", encoding="utf-8")

            fake_hc = bin_dir / "hc"
            fake_hc.write_text(
                f"""#!{sys.executable}
import json, os, sys
from pathlib import Path

args = sys.argv[1:]
state_file = Path({str(parent_state_file)!r})
delivered_file = Path({str(delivered_file)!r})

if args[:2] in (["get", "t14"], ["get", "t15"]):
    print(json.dumps({{"address": args[1], "state": "live", "created_ms": 99,
                       "labels": {{"handoff.origin": "t13:42"}}}}))
    sys.exit(0)
if args[:2] == ["get", "t13"]:
    st = state_file.read_text(encoding="utf-8").strip()
    print(json.dumps({{"address": "t13", "state": "live", "created_ms": 42, "turn": 1,
                       "status": {{"app": "codex", "state": st}}}}))
    sys.exit(0)
if args[0] == "send":
    st = state_file.read_text(encoding="utf-8").strip()
    if "--if" in args and st != "idle":
        sys.stderr.write(json.dumps({{"error": {{"kind": "status_mismatch", "message": "not idle"}}}}))
        sys.exit(10)
    with open(delivered_file, "a", encoding="utf-8") as fh:
        fh.write(json.dumps({{"args": args, "sender": os.getenv("HC_TERMINAL_ID")}}) + "\\n")
    state_file.write_text("working", encoding="utf-8")
    print(json.dumps({{"turn": 2, "started": True}}))
    sys.exit(0)
sys.stderr.write("unexpected args: " + repr(args))
sys.exit(1)
""",
                encoding="utf-8",
            )
            fake_hc.chmod(fake_hc.stat().st_mode | stat.S_IXUSR)

            env = os.environ.copy()
            env["PATH"] = f"{bin_dir}:{env.get('PATH', '')}"
            env["HERDR_HANDOFF_STATE_DIR"] = str(state_dir)

            script = str(Path(handoff.__file__).resolve())
            for sender, text, expected_pending in (
                ("t14", "archive-guard — Complete.", 1),
                ("t15", "tab-fix — Complete.", 2),
            ):
                worker_env = {**env, "HC_TERMINAL_ID": sender}
                proc = subprocess.run(
                    [sys.executable, script, "send", "--back", "--wait-idle", "0", "--queue"],
                    input=text,
                    text=True,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.PIPE,
                    env=worker_env,
                    timeout=10,
                )
                self.assertEqual(proc.returncode, 0, proc.stderr)
                result = json.loads(proc.stdout)
                self.assertEqual(result["status"], "queued")
                self.assertEqual(result["destination"], "t13")
                self.assertEqual(result["pending"], expected_pending)
            self.assertFalse(delivered_file.exists())

            # Parent becomes idle; flusher delivers report #1 and parent flips back to working.
            parent_state_file.write_text("idle", encoding="utf-8")
            deadline = time.monotonic() + 8
            while time.monotonic() < deadline and not delivered_file.exists():
                time.sleep(0.1)

            self.assertTrue(delivered_file.exists(), "Detached flusher did not deliver first report")
            delivered = [json.loads(line) for line in delivered_file.read_text(encoding="utf-8").splitlines()]
            self.assertEqual(len(delivered), 1)
            self.assertEqual(delivered[0]["sender"], "t14")
            self.assertEqual(
                delivered[0]["args"],
                ["send", "--if", "idle", "t13", "--", "Agent handoff:\narchive-guard — Complete."],
            )
            self.assertEqual(parent_state_file.read_text(encoding="utf-8").strip(), "working")

            # Parent finishes report #1 ("done"); flusher delivers report #2 with t15 attribution.
            parent_state_file.write_text("done", encoding="utf-8")
            deadline = time.monotonic() + 8
            while time.monotonic() < deadline:
                delivered = [json.loads(line) for line in delivered_file.read_text(encoding="utf-8").splitlines()]
                if len(delivered) >= 2:
                    break
                time.sleep(0.1)

            self.assertEqual(len(delivered), 2, "Detached flusher did not deliver second report")
            self.assertEqual(delivered[1]["sender"], "t15")
            self.assertEqual(
                delivered[1]["args"],
                ["send", "t13", "--", "Agent handoff:\ntab-fix — Complete."],
            )

            # Queue should be drained and detached flusher should exit cleanly.
            qdir = handoff.queue_dir(state_dir, "t13", "42")
            q_deadline = time.monotonic() + 6
            while time.monotonic() < q_deadline:
                listing = handoff.list_queue(SimpleNamespace(to="t13", state_dir=str(state_dir)))
                if not listing["pending"] and not handoff.flusher_is_running(qdir):
                    break
                time.sleep(0.1)
            self.assertEqual(listing["pending"], [])
            self.assertEqual(listing["failed"], [])
            self.assertFalse(handoff.flusher_is_running(qdir))
