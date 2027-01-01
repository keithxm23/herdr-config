"""Route local Herdr handoffs. Prompt text always comes from stdin."""
import argparse
from contextlib import contextmanager
import fcntl
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import subprocess
import sys
import tempfile
import time

AGENTS = ("codex", "claude", "copilot", "agy", "antigravity")
APP_TO_PROVIDER = {
    "codex": "codex",
    "claude": "claude",
    "claude-code": "claude",
    "copilot": "copilot",
    "agy": "agy",
    "antigravity": "agy",
}
READY_STATES = ("idle", "done")
BUSY_STATES = ("working", "blocked", "error")
RETRYABLE_SEND_KINDS = ("status_mismatch", "blocked", "cancelled")
GONE_KINDS = ("not_found", "finished")
EXIT_CODE_KINDS = {
    3: "not_found",
    7: "needs_target",
    9: "blocked",
    10: "status_mismatch",
    11: "finished",
}
POLL_SECONDS = 2
WORKER_WAIT_IDLE = 15
APP_MISSING_GRACE_SECONDS = 30
POST_SEND_SETTLE_SECONDS = 5
FLUSHER_LOCK_WAIT_SECONDS = 2


class HcError(Exception):
    def __init__(self, returncode, kind=None, message=None, hint=None, raw=""):
        self.returncode = returncode
        self.kind = kind or EXIT_CODE_KINDS.get(returncode)
        self.message = message or raw or "hc failed. Check delivery before retrying."
        self.hint = hint
        self.raw = raw
        super().__init__(self.message)


def hc(*args, env=None):
    result = subprocess.run(
        ["hc", *args],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        env=env,
    )
    if result.returncode:
        raw = (result.stderr or result.stdout or "").strip()
        kind, message, hint = None, None, None
        if raw:
            try:
                err = json.loads(raw).get("error")
                if isinstance(err, dict):
                    kind = err.get("kind")
                    message = err.get("message")
                    hint = err.get("hint")
            except ValueError:
                pass
        raise HcError(result.returncode, kind=kind, message=message, hint=hint, raw=raw)
    return json.loads(result.stdout or "{}")


def resolve_state_dir(override=None):
    if override:
        base = Path(override)
    elif os.getenv("HERDR_HANDOFF_STATE_DIR"):
        base = Path(os.environ["HERDR_HANDOFF_STATE_DIR"])
    else:
        xdg = os.getenv("XDG_STATE_HOME")
        base = (Path(xdg) if xdg else Path.home() / ".local" / "state") / "herdr-handoff"
    try:
        base.mkdir(parents=True, exist_ok=True)
        os.chmod(base, 0o700)
        return base
    except OSError:
        fallback = Path(tempfile.gettempdir()) / f"herdr-handoff-{os.getuid()}"
        fallback.mkdir(parents=True, exist_ok=True)
        os.chmod(fallback, 0o700)
        return fallback


def queue_dir(state_dir, address, created):
    key = re.sub(r"[^A-Za-z0-9_.-]+", "_", f"{address}_{created}")
    return Path(state_dir) / "queues" / key


def failed_dir(state_dir):
    return Path(state_dir) / "failed"


def log_flusher(state_dir, message):
    try:
        stamp = time.strftime("%Y-%m-%dT%H:%M:%S")
        with open(Path(state_dir) / "flusher.log", "a", encoding="utf-8") as handle:
            handle.write(f"[{stamp}] {message}\n")
    except OSError:
        pass


@contextmanager
def file_lock(path):
    path.parent.mkdir(parents=True, exist_ok=True)
    with open(path, "a+") as handle:
        fcntl.flock(handle.fileno(), fcntl.LOCK_EX)
        try:
            yield handle
        finally:
            fcntl.flock(handle.fileno(), fcntl.LOCK_UN)


def try_acquire_lock(path):
    path.parent.mkdir(parents=True, exist_ok=True)
    handle = open(path, "a+")
    try:
        fcntl.flock(handle.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        handle.close()
        return None
    return handle


def release_lock(handle):
    try:
        fcntl.flock(handle.fileno(), fcntl.LOCK_UN)
    finally:
        handle.close()


def flusher_is_running(qdir):
    handle = try_acquire_lock(qdir / ".flusher.lock")
    if handle is None:
        return True
    release_lock(handle)
    return False


def pending_files(qdir):
    if not qdir.is_dir():
        return []
    return sorted(p for p in qdir.iterdir() if p.is_file() and p.suffix == ".json" and not p.name.startswith("."))


def spawn_flusher(address, created, state_dir):
    subprocess.Popen(
        [
            sys.executable,
            os.path.abspath(__file__),
            "_flush",
            "--destination", address,
            "--created", str(created),
            "--state-dir", str(state_dir),
        ],
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        start_new_session=True,
        close_fds=True,
    )


def enqueue_report(state_dir, address, created, sender, prompt):
    qdir = queue_dir(state_dir, address, created)
    qdir.mkdir(parents=True, exist_ok=True)
    need_spawn = False
    with file_lock(qdir / ".queue.lock"):
        existing = pending_files(qdir)
        for path in existing:
            try:
                data = json.loads(path.read_text(encoding="utf-8"))
            except (OSError, ValueError):
                continue
            if data.get("sender") == (sender or "") and data.get("prompt") == prompt:
                entry = data
                deduplicated = True
                pending_count = len(existing)
                need_spawn = not flusher_is_running(qdir)
                break
        else:
            entry_id = f"{time.time_ns():020d}-{os.getpid()}-{secrets.token_hex(3)}"
            entry = {
                "id": entry_id,
                "destination": address,
                "created_ms": str(created),
                "sender": sender or "",
                "prompt": prompt,
                "queued_at": time.time(),
            }
            tmp = qdir / f".{entry_id}.tmp"
            final = qdir / f"{entry_id}.json"
            tmp.write_text(json.dumps(entry, ensure_ascii=False), encoding="utf-8")
            os.replace(tmp, final)
            deduplicated = False
            pending_count = len(existing) + 1
            need_spawn = not flusher_is_running(qdir)
    if need_spawn:
        spawn_flusher(address, created, state_dir)
    return entry, pending_count, deduplicated


def move_to_failed(state_dir, path, reason):
    fdir = failed_dir(state_dir)
    fdir.mkdir(parents=True, exist_ok=True)
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        data = {"id": path.stem}
    data["failed_at"] = time.time()
    data["error"] = reason
    dest = fdir / path.name
    tmp = fdir / f".{path.name}.tmp"
    tmp.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")
    os.replace(tmp, dest)
    try:
        path.unlink()
    except OSError:
        pass


def fail_remaining(state_dir, qdir, reason):
    with file_lock(qdir / ".queue.lock"):
        for path in pending_files(qdir):
            move_to_failed(state_dir, path, reason)


def sessions():
    for row in hc("ls")["terminals"]:
        address = row["address"]
        if "/" in address or row.get("agent") not in APP_TO_PROVIDER or row["state"] != "live":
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
        args.provider = APP_TO_PROVIDER.get(app)
        if not args.provider:
            raise SystemExit("Cannot identify the current provider. Specify codex, claude, copilot or agy.")
    else:
        args.provider = APP_TO_PROVIDER.get(args.provider, args.provider)
    if not shutil.which(args.provider):
        raise SystemExit(f"{args.provider} is unavailable on PATH")
    command = [args.provider]
    if args.provider == "codex":
        command.append("--no-daemon")
    if args.model:
        command += ["--model", args.model]
    if args.effort is not None:
        if args.provider == "codex":
            command += ["-c", "model_reasoning_effort=" + json.dumps(args.effort)]
        else:
            command += ["--effort", args.effort]
    if args.provider in ("copilot", "agy"):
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
                   f'python3 "{os.path.abspath(__file__)}" send --back --wait-idle {WORKER_WAIT_IDLE} --queue\n'
                   "Include your name, status, changes, checks and results, deviations and "
                   "open issues. Ask the parent to independently review and recommend next steps. "
                   'If the command returns status "queued", report that delivery is queued for '
                   "when the parent is idle and do not resend. "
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
    except (SystemExit, HcError) as error:
        raise SystemExit(f"Opened {address}. Return setup failed. Do not relaunch. "
                         f"Use send --to {current} after verifying the destination. {error}")
    if args.action == "worker":
        focus = subprocess.run(["herdr-app", "do", "pane.focus", "--pane", panes[0]],
                               stdout=subprocess.DEVNULL)
        tab["parent_focused"] = focus.returncode == 0
    return {**tab, "address": address, "name": args.name}


def inspect_destination(address, expected_created=None):
    dest = hc("get", address)
    if expected_created is not None and str(dest.get("created_ms")) != str(expected_created):
        return "origin_changed", dest
    status = dest.get("status") or {}
    if dest.get("state") != "live" or dest.get("address") != address:
        return "unavailable", dest
    if status.get("app") not in APP_TO_PROVIDER:
        return "no_agent", dest
    state = status.get("state")
    if state in READY_STATES:
        return "ready", dest
    return "busy", dest


def deliver_once(address, state, prompt, sender=None):
    cmd = ["send"]
    if state == "idle":
        cmd += ["--if", "idle"]
    cmd += [address, "--", "Agent handoff:\n" + prompt]
    if sender is None:
        return hc(*cmd)
    env = os.environ.copy()
    if sender:
        env["HC_TERMINAL_ID"] = sender
    else:
        env.pop("HC_TERMINAL_ID", None)
    return hc(*cmd, env=env)


def release_direct_lock_and_kick(qdir, lock_handle, address, created, state_dir):
    with file_lock(qdir / ".queue.lock"):
        has_pending = bool(pending_files(qdir))
        release_lock(lock_handle)
    if has_pending:
        spawn_flusher(address, created, state_dir)


def send(args, current, prompt):
    if args.back:
        if not current:
            raise SystemExit("No current Herdr session.")
        source = hc("get", current)["labels"].get("handoff.origin", "")
        address, _, expected_created = source.partition(":")
        if not expected_created:
            raise SystemExit("No recorded origin. Specify a destination.")
    else:
        address = resolve(args.to)
        expected_created = None
    if address == current:
        raise SystemExit("Refusing to send to this session.")

    use_queue = bool(getattr(args, "queue", False))
    state_dir = resolve_state_dir(getattr(args, "state_dir", None)) if use_queue else None
    deadline = time.monotonic() + args.wait_idle
    pinned_created = expected_created

    while True:
        try:
            kind, dest = inspect_destination(address, pinned_created)
        except HcError as error:
            if error.kind in GONE_KINDS:
                raise SystemExit(f"{address} is unavailable. Nothing sent.")
            raise SystemExit(str(error))

        if kind == "origin_changed":
            raise SystemExit("Origin has changed. Specify a destination.")
        if kind in ("unavailable", "no_agent"):
            raise SystemExit(f"{address} is unavailable. Nothing sent.")

        created = str(dest["created_ms"])
        if pinned_created is None:
            pinned_created = created
        state = (dest.get("status") or {}).get("state")

        if use_queue:
            qdir = queue_dir(state_dir, address, created)
            if pending_files(qdir):
                entry, pending_count, deduplicated = enqueue_report(
                    state_dir, address, created, current, prompt
                )
                return {
                    "status": "queued",
                    "destination": address,
                    "queue_id": entry["id"],
                    "pending": pending_count,
                    "deduplicated": deduplicated,
                    "state": state,
                    "message": (
                        f"{address} already has queued handoffs; report queued in order "
                        "for automatic delivery when idle. Do not resend."
                    ),
                }
            if kind == "ready":
                lock_handle = try_acquire_lock(qdir / ".flusher.lock")
                if lock_handle is not None:
                    with file_lock(qdir / ".queue.lock"):
                        still_empty = not pending_files(qdir)
                    if still_empty:
                        try:
                            result = deliver_once(address, state, prompt)
                        except HcError as error:
                            release_direct_lock_and_kick(qdir, lock_handle, address, created, state_dir)
                            if error.kind in RETRYABLE_SEND_KINDS:
                                if time.monotonic() >= deadline:
                                    entry, pending_count, deduplicated = enqueue_report(
                                        state_dir, address, created, current, prompt
                                    )
                                    return {
                                        "status": "queued",
                                        "destination": address,
                                        "queue_id": entry["id"],
                                        "pending": pending_count,
                                        "deduplicated": deduplicated,
                                        "state": error.kind,
                                        "message": (
                                            f"{address} became busy ({error.kind}); report queued "
                                            "for automatic delivery when idle. Do not resend."
                                        ),
                                    }
                                time.sleep(POLL_SECONDS)
                                continue
                            if error.kind in GONE_KINDS:
                                raise SystemExit(f"{address} is unavailable. Nothing sent.")
                            raise SystemExit(str(error))
                        release_direct_lock_and_kick(qdir, lock_handle, address, created, state_dir)
                        return {"status": "sent", "destination": address, "result": result}
                    release_direct_lock_and_kick(qdir, lock_handle, address, created, state_dir)
                    entry, pending_count, deduplicated = enqueue_report(
                        state_dir, address, created, current, prompt
                    )
                    return {
                        "status": "queued",
                        "destination": address,
                        "queue_id": entry["id"],
                        "pending": pending_count,
                        "deduplicated": deduplicated,
                        "state": state,
                        "message": (
                            f"{address} already has queued handoffs; report queued in order "
                            "for automatic delivery when idle. Do not resend."
                        ),
                    }
                # Another sender/flusher holds the lock: queue immediately behind it.
                entry, pending_count, deduplicated = enqueue_report(
                    state_dir, address, created, current, prompt
                )
                return {
                    "status": "queued",
                    "destination": address,
                    "queue_id": entry["id"],
                    "pending": pending_count,
                    "deduplicated": deduplicated,
                    "state": state,
                    "message": (
                        f"{address} is currently busy; report queued for automatic delivery "
                        "when idle. Do not resend."
                    ),
                }
            if time.monotonic() >= deadline:
                entry, pending_count, deduplicated = enqueue_report(
                    state_dir, address, created, current, prompt
                )
                return {
                    "status": "queued",
                    "destination": address,
                    "queue_id": entry["id"],
                    "pending": pending_count,
                    "deduplicated": deduplicated,
                    "state": state,
                    "message": (
                        f"{address} is currently {state or 'busy'}; report queued for "
                        "automatic delivery when idle. Do not resend."
                    ),
                }
            time.sleep(POLL_SECONDS)
            continue

        if kind == "ready":
            try:
                result = deliver_once(address, state, prompt)
            except HcError as error:
                if error.kind in RETRYABLE_SEND_KINDS:
                    if time.monotonic() >= deadline:
                        raise SystemExit(f"{address} is not idle. Nothing sent.")
                    time.sleep(POLL_SECONDS)
                    continue
                if error.kind in GONE_KINDS:
                    raise SystemExit(f"{address} is unavailable. Nothing sent.")
                raise SystemExit(str(error))
            return {"status": "sent", "destination": address, "result": result}

        if time.monotonic() >= deadline:
            raise SystemExit(f"{address} is not idle. Nothing sent.")
        time.sleep(POLL_SECONDS)


def wait_after_send(address, created, before_turn, result):
    if isinstance(result, dict) and result.get("started") is True:
        time.sleep(POLL_SECONDS)
        return
    deadline = time.monotonic() + POST_SEND_SETTLE_SECONDS
    while time.monotonic() < deadline:
        time.sleep(1)
        try:
            kind, dest = inspect_destination(address, created)
        except HcError:
            return
        if kind != "ready":
            return
        if before_turn is not None and dest.get("turn") != before_turn:
            return


def flush_queue(address, created, state_dir):
    state_dir = resolve_state_dir(state_dir)
    qdir = queue_dir(state_dir, address, created)
    qdir.mkdir(parents=True, exist_ok=True)

    lock_deadline = time.monotonic() + FLUSHER_LOCK_WAIT_SECONDS
    flusher_handle = None
    while True:
        flusher_handle = try_acquire_lock(qdir / ".flusher.lock")
        if flusher_handle is not None:
            break
        if time.monotonic() >= lock_deadline:
            return
        time.sleep(0.2)

    missing_agent_since = None
    try:
        while True:
            with file_lock(qdir / ".queue.lock"):
                files = pending_files(qdir)
                if not files:
                    release_lock(flusher_handle)
                    flusher_handle = None
                    return
                head_path = files[0]
                try:
                    entry = json.loads(head_path.read_text(encoding="utf-8"))
                except (OSError, ValueError) as error:
                    move_to_failed(state_dir, head_path, f"Unreadable queue entry: {error}")
                    continue

            try:
                kind, dest = inspect_destination(address, created)
            except HcError as error:
                if error.kind in GONE_KINDS:
                    reason = f"{address} is unavailable ({error.kind})."
                    log_flusher(state_dir, f"Failing queue for {address}: {reason}")
                    fail_remaining(state_dir, qdir, reason)
                    continue
                log_flusher(state_dir, f"Transient hc get error for {address}: {error}")
                time.sleep(POLL_SECONDS)
                continue

            if kind in ("origin_changed", "unavailable"):
                reason = f"{address} is no longer available ({kind})."
                log_flusher(state_dir, f"Failing queue for {address}: {reason}")
                fail_remaining(state_dir, qdir, reason)
                continue

            if kind == "no_agent":
                if missing_agent_since is None:
                    missing_agent_since = time.monotonic()
                if time.monotonic() - missing_agent_since >= APP_MISSING_GRACE_SECONDS:
                    reason = f"{address} no longer has an active agent."
                    log_flusher(state_dir, f"Failing queue for {address}: {reason}")
                    fail_remaining(state_dir, qdir, reason)
                    continue
                time.sleep(POLL_SECONDS)
                continue

            missing_agent_since = None
            if kind != "ready":
                time.sleep(POLL_SECONDS)
                continue

            state = (dest.get("status") or {}).get("state")
            before_turn = dest.get("turn")
            try:
                result = deliver_once(address, state, entry["prompt"], sender=entry.get("sender", ""))
            except HcError as error:
                if error.kind in RETRYABLE_SEND_KINDS:
                    log_flusher(state_dir, f"Retryable send error for {address} ({error.kind}); will retry")
                    time.sleep(POLL_SECONDS)
                    continue
                if error.kind in GONE_KINDS:
                    reason = f"{address} is unavailable ({error.kind})."
                    log_flusher(state_dir, f"Failing queue for {address}: {reason}")
                    fail_remaining(state_dir, qdir, reason)
                    continue
                reason = f"Uncertain send failure: {error}"
                log_flusher(state_dir, f"Moving {entry.get('id')} to failed: {reason}")
                with file_lock(qdir / ".queue.lock"):
                    if head_path.exists():
                        move_to_failed(state_dir, head_path, reason)
                time.sleep(POLL_SECONDS)
                continue

            with file_lock(qdir / ".queue.lock"):
                try:
                    head_path.unlink()
                except OSError:
                    pass
                has_more = bool(pending_files(qdir))
            log_flusher(state_dir, f"Delivered {entry.get('id')} from {entry.get('sender') or 'unknown'} to {address}")
            if has_more:
                wait_after_send(address, created, before_turn, result)
    finally:
        if flusher_handle is not None:
            release_lock(flusher_handle)


def summarize_entry(data, include_error=False):
    prompt = data.get("prompt", "")
    first_line = next((line.strip() for line in prompt.splitlines() if line.strip()), "")
    summary = {
        "id": data.get("id"),
        "destination": data.get("destination"),
        "created_ms": data.get("created_ms"),
        "sender": data.get("sender"),
        "queued_at": data.get("queued_at"),
        "preview": first_line[:120],
    }
    if include_error:
        summary["failed_at"] = data.get("failed_at")
        summary["error"] = data.get("error")
    return summary


def list_queue(args):
    state_dir = resolve_state_dir(getattr(args, "state_dir", None))
    target = resolve(args.to) if args.to else None
    pending = []
    queues_root = state_dir / "queues"
    if queues_root.is_dir():
        for qdir in sorted(queues_root.iterdir()):
            if not qdir.is_dir():
                continue
            for path in pending_files(qdir):
                try:
                    data = json.loads(path.read_text(encoding="utf-8"))
                except (OSError, ValueError):
                    continue
                if target and data.get("destination") != target:
                    continue
                pending.append(summarize_entry(data))
    failed = []
    fdir = failed_dir(state_dir)
    if fdir.is_dir():
        for path in pending_files(fdir):
            try:
                data = json.loads(path.read_text(encoding="utf-8"))
            except (OSError, ValueError):
                continue
            if target and data.get("destination") != target:
                continue
            failed.append(summarize_entry(data, include_error=True))
    return {"pending": pending, "failed": failed}


def kick_flushers(args):
    state_dir = resolve_state_dir(getattr(args, "state_dir", None))
    target = resolve(args.to) if args.to else None
    started = []
    running = []
    queues_root = state_dir / "queues"
    if queues_root.is_dir():
        for qdir in sorted(queues_root.iterdir()):
            if not qdir.is_dir():
                continue
            files = pending_files(qdir)
            if not files:
                continue
            try:
                first = json.loads(files[0].read_text(encoding="utf-8"))
            except (OSError, ValueError):
                continue
            address = first.get("destination")
            created = first.get("created_ms")
            if not address or not created:
                continue
            if target and address != target:
                continue
            if flusher_is_running(qdir):
                running.append({"destination": address, "pending": len(files)})
            else:
                spawn_flusher(address, created, state_dir)
                started.append({"destination": address, "pending": len(files)})
    return {"started": started, "already_running": running}


def main():
    parser = argparse.ArgumentParser()
    actions = parser.add_subparsers(dest="action", required=True)
    actions.add_parser("list")
    new = actions.add_parser("new")
    new.add_argument("provider", nargs="?", choices=AGENTS)
    new.add_argument("--name", required=True)
    new.add_argument("--model")
    new.add_argument("--effort", choices=["none", "minimal", "low", "medium", "high", "xhigh", "max"])
    worker = actions.add_parser("worker")
    worker.set_defaults(provider="codex")
    worker.add_argument("--name", required=True)
    worker.add_argument("--model")
    worker.add_argument("--effort")
    sender = actions.add_parser("send")
    sender.add_argument("--wait-idle", type=int, default=0)
    sender.add_argument("--queue", action="store_true")
    target = sender.add_mutually_exclusive_group(required=True)
    target.add_argument("--to")
    target.add_argument("--back", action="store_true")
    queue_cmd = actions.add_parser("queue")
    queue_cmd.add_argument("--to")
    flush_cmd = actions.add_parser("flush")
    flush_cmd.add_argument("--to")
    internal_flush = actions.add_parser("_flush")
    internal_flush.add_argument("--destination", required=True)
    internal_flush.add_argument("--created", required=True)
    internal_flush.add_argument("--state-dir")
    args = parser.parse_args()
    try:
        if args.action == "list":
            return list(sessions())
        if args.action == "queue":
            return list_queue(args)
        if args.action == "flush":
            return kick_flushers(args)
        if args.action == "_flush":
            flush_queue(args.destination, args.created, args.state_dir)
            return None
        prompt = sys.stdin.read().strip()
        if not prompt:
            parser.error("Provide the handoff on stdin.")
        current = os.getenv("HC_TERMINAL_ID")
        return (launch if args.action != "send" else send)(args, current, prompt)
    except HcError as error:
        raise SystemExit(str(error))


if __name__ == "__main__":
    output = main()
    if output is not None:
        print(json.dumps(output, indent=2, ensure_ascii=False))
