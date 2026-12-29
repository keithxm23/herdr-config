import json
import os
import sys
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
        hc.return_value = {"labels": {"herdr.space": "s"}, "created_ms": 42}
        window.return_value = json.dumps({"spaces": [{"id": "s", "tabs": [{"terminals": [
            {"terminal": "t2", "pane": "other"}, {"terminal": "t1", "pane": "parent"}]}]}]})
        run.return_value = SimpleNamespace(returncode=0, stdout='{"terminal":"t3"}')
        worker_prompt = (
            "You are worker demo for Herdr t1. Stay within the task below. Do not delegate. "
            "On completion or blockage, automatically submit one report using the following "
            "command with a quoted heredoc on stdin (request local Herdr access if needed): "
            f'python3 "{Path(handoff.__file__).absolute()}" send --back --wait-idle 120\n'
            "Include your name, status, changes, checks and results, deviations and open issues. "
            "Ask the parent to independently review and recommend next steps. "
            "If delivery fails, display the report here. Never resend uncertain delivery.\n\n"
            "check files"
        )
        cases = [
            ("worker", [], []),
            ("worker", ["--model", "example-model", "--effort", "xhigh"],
             ["--model", "example-model", "-c", 'model_reasoning_effort="xhigh"']),
            ("worker", ["--model", "example-model"], ["--model", "example-model"]),
            ("worker", ["--effort", "low"], ["-c", 'model_reasoning_effort="low"']),
            ("new", ["codex"], []),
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
                    self.assertEqual(request["argv"], [
                        "codex", "Handoff from Herdr t1. Use agent-handoff send --back "
                        "only when asked to return results.\n\ncheck files"])

    @patch("handoff.time.sleep")
    @patch("handoff.hc")
    def test_return(self, hc, sleep):
        origin = {"labels": {"handoff.origin": "t1:42"}}
        def parent(state, created=42):
            return {"address": "t1", "state": "live", "created_ms": created,
                    "status": {"app": "codex", "state": state}}
        args = SimpleNamespace(back=True, wait_idle=120)
        hc.side_effect = [origin, parent("working"), parent("idle"), {}]
        handoff.send(args, "t3", "done")
        hc.assert_called_with("send", "--if", "idle", "t1", "Agent handoff:\ndone")
        for dest in (parent("idle", 43), parent("blocked"), parent("working")):
            args.wait_idle = 0
            hc.side_effect = [origin, dest]
            with self.assertRaises(SystemExit):
                handoff.send(args, "t3", "done")
