"""Route local Herdr handoffs. Prompt text always comes from stdin."""
import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import time

AGENTS = ("codex", "claude", "copilot")


def hc(*args):
    result = subprocess.run(["hc", *args], stdout=subprocess.PIPE, text=True)
    if result.returncode:
        raise SystemExit(result.stdout or "hc failed. Check delivery before retrying.")
    return json.loads(result.stdout or "{}")


def sessions():
    for row in hc("ls")["terminals"]:
        address = row["address"]
        if "/" in address or row.get("agent") not in AGENTS or row["state"] != "live":
            continue
        info = hc("get", address)
        yield {**row, "name": info.get("name") or info["labels"].get("handoff.name"), "title": info.get("title")}


def resolve(target):
    if re.fullmatch(r"t[0-9][a-z0-9]*", target):
        return target
    rows = list(sessions())
    key = target.strip().casefold()
    matches = [r for r in rows if key and any(key in (r.get(k) or "").casefold()
                                             for k in ("name", "title"))]
    if len(matches) != 1:
        raise SystemExit("Expected one match. Select an address from " + json.dumps(matches or rows))
    return matches[0]["address"]


def launch(args, current, prompt):
    if not current:
        raise SystemExit("Launch from inside Herdr to enable return routing.")
    origin = hc("get", current)
    if args.provider is None:
        app = (origin.get("status") or {}).get("app")
        if app not in AGENTS:
            raise SystemExit("Cannot identify the current provider. Specify codex, claude or copilot.")
        args.provider = app
    if not shutil.which(args.provider):
        raise SystemExit(f"{args.provider} is unavailable on PATH")
    command = [args.provider]
    if args.model:
        command += ["--model", args.model]
    if args.effort is not None:
        if args.provider == "codex":
            command += ["-c", "model_reasoning_effort=" + json.dumps(args.effort)]
        else:
            command += ["--effort", args.effort]
    if args.provider == "copilot":
        command.append("-i")
    message = ("Handoff from Herdr " + current + ". Use agent-handoff send --back "
               "only when asked to return results.\n\n" + prompt)
    space = origin["labels"].get("herdr.space")
    if not space or not shutil.which("herdr-app"):
        raise SystemExit("Open the originating session in a Herdr desktop tab first.")
    if args.action == "worker":
        window = json.loads(subprocess.check_output(["herdr-app", "ls"], text=True))
        panes = [t["pane"] for sp in window["spaces"] if sp["id"] == space
                 for tab in sp["tabs"] for t in tab["terminals"]
                 if t.get("terminal") == current]
        if len(panes) != 1:
            raise SystemExit("Cannot identify a unique parent pane. Nothing launched.")
        message = (f"You are worker {args.name} for Herdr {current}. "
                   "Stay within the task below. Do not delegate. On completion or blockage, "
                   "automatically submit one report using the following command with a quoted "
                   "heredoc on stdin (request local Herdr access if needed): "
                   f'python3 "{os.path.abspath(__file__)}" send --back --wait-idle 120\n'
                   "Include your name, status, changes, checks and results, deviations and "
                   "open issues. Ask the parent to independently review and recommend next steps. "
                   "If delivery fails, display the report here. Never resend uncertain delivery.\n\n"
                   + prompt)
        action = "pane.split"
        request = {"direction": "right", "pane": panes[0],
                   "argv": [*command, "--cd", os.getcwd(), message]}
    else:
        action = "tab.new"
        request = {"space": space, "name": args.name, "folder": os.getcwd(),
                   "argv": [*command, message], "focus": True}
    result = subprocess.run(["herdr-app", "do", action, json.dumps(request, ensure_ascii=False)],
                            stdout=subprocess.PIPE, text=True)
    if result.returncode:
        raise SystemExit(result.stdout or "Check Herdr tabs before retrying the launch.")
    tab = json.loads(result.stdout)
    address = tab["terminal"]
    try:
        hc("label", address, f"handoff.origin={current}:{origin['created_ms']}",
           "handoff.name=" + args.name)
    except SystemExit as error:
        raise SystemExit(f"Opened {address}. Return setup failed. Do not relaunch. "
                         f"Use send --to {current} after verifying the destination. {error}")
    if args.action == "worker":
        focus = subprocess.run(["herdr-app", "do", "pane.focus", "--pane", panes[0]],
                               stdout=subprocess.DEVNULL)
        tab["parent_focused"] = focus.returncode == 0
    return {**tab, "address": address, "name": args.name}


def send(args, current, prompt):
    if args.back:
        if not current:
            raise SystemExit("No current Herdr session.")
        source = hc("get", current)["labels"].get("handoff.origin", "")
        address, _, created = source.partition(":")
        if not created:
            raise SystemExit("No recorded origin. Specify a destination.")
    else:
        address = resolve(args.to)
    if address == current:
        raise SystemExit("Refusing to send to this session.")
    deadline = time.monotonic() + args.wait_idle
    while True:
        dest = hc("get", address)
        if args.back and str(dest["created_ms"]) != created:
            raise SystemExit("Origin has changed. Specify a destination.")
        status = dest.get("status") or {}
        if (dest["state"] != "live" or status.get("app") not in AGENTS
                or dest["address"] != address):
            raise SystemExit(f"{address} is unavailable. Nothing sent.")
        if status.get("state") == "idle":
            break
        if status.get("state") != "working" or time.monotonic() >= deadline:
            raise SystemExit(f"{address} is not idle. Nothing sent.")
        time.sleep(2)
    return {"destination": address, "result": hc("send", "--if", "idle", address,
                                                "Agent handoff:\n" + prompt)}


def main():
    parser = argparse.ArgumentParser()
    actions = parser.add_subparsers(dest="action", required=True)
    actions.add_parser("list")
    new = actions.add_parser("new")
    new.add_argument("provider", nargs="?", choices=AGENTS)
    new.add_argument("--name", required=True)
    new.add_argument("--model")
    new.add_argument("--effort", choices=["minimal", "low", "medium", "high", "xhigh", "max"])
    worker = actions.add_parser("worker")
    worker.set_defaults(provider="codex")
    worker.add_argument("--name", required=True)
    worker.add_argument("--model")
    worker.add_argument("--effort")
    sender = actions.add_parser("send")
    sender.add_argument("--wait-idle", type=int, default=0)
    target = sender.add_mutually_exclusive_group(required=True)
    target.add_argument("--to")
    target.add_argument("--back", action="store_true")
    args = parser.parse_args()
    if args.action == "list":
        return list(sessions())
    prompt = sys.stdin.read().strip()
    if not prompt:
        parser.error("Provide the handoff on stdin.")
    current = os.getenv("HC_TERMINAL_ID")
    return (launch if args.action != "send" else send)(args, current, prompt)


if __name__ == "__main__":
    print(json.dumps(main(), indent=2, ensure_ascii=False))
