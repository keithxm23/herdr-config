#!/usr/bin/env python3
import glob
import json
import os
import sys


def main():
    home = os.path.expanduser("~")
    sessions = []
    for path in glob.glob(os.path.join(home, ".claude", "projects", "*", "*.jsonl")):
        session_id = os.path.splitext(os.path.basename(path))[0]
        name = cwd = branch = None
        modified = 0
        try:
            stat = os.stat(path)
            modified = stat.st_mtime
            with open(path, encoding="utf-8", errors="replace") as stream:
                for line in stream:
                    try:
                        event = json.loads(line)
                    except json.JSONDecodeError:
                        continue
                    if event.get("isSidechain"):
                        continue
                    if event.get("sessionId") == session_id:
                        cwd = event.get("cwd") or cwd
                        branch = event.get("gitBranch") or branch
                    title = event.get("aiTitle")
                    if title and not name:
                        name = title
                    if event.get("type") == "user" and not name:
                        content = event.get("message", {}).get("content")
                        if isinstance(content, str):
                            name = " ".join(content.split())
                    timestamp = event.get("timestamp")
                    if timestamp:
                        from datetime import datetime

                        try:
                            candidate = datetime.fromisoformat(timestamp.replace("Z", "+00:00")).timestamp()
                            modified = max(modified, candidate)
                        except ValueError:
                            pass
        except OSError:
            continue
        if len(name or "") > 240:
            name = name[:237] + "..."
        sessions.append({
            "source": "claude",
            "resumeId": session_id,
            "taskId": None,
            "name": name or session_id,
            "createdAt": None,
            "modifiedAt": int(modified * 1000),
            "cwd": cwd,
            "repository": None,
            "branch": None if branch in ("", "HEAD") else branch,
        })
    sessions.sort(key=lambda session: session["modifiedAt"], reverse=True)
    json.dump({"sessions": sessions}, sys.stdout)


if __name__ == "__main__":
    main()
