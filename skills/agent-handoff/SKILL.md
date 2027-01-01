---
name: agent-handoff
description: Launch an independent Herdr agent for a review or delegated task, send context to a named running agent, or send findings back to the originating session. For visible implementation followed by parent review use delegate-and-review instead. Use when the user requests an actual handoff, not a draft prompt or an ordinary in-session review.
---

Run the bundled Python 3 helper by absolute path from the intended project directory. Replace $HELPER below with the path to scripts/handoff.py beside this skill. Use quoted heredocs for prompt text.

For a fresh review or delegation, use the helper’s new command to open and focus an interactive tab in the originating Herdr space. Avoid background workers, native subagents and noninteractive CLI modes. Report the tab name and address. Choose a unique short lowercase slug. Pass the explicitly requested provider (codex, claude, copilot or agy). Otherwise omit the provider argument so the helper uses the current session’s provider. If detection fails, ask which provider to use. Honor any requested model and effort. Omit unspecified model and effort for provider defaults. Check local provider help for supported flags and values if uncertain. Never silently substitute a different model.

    python3 "$HELPER" new --name review-auth <<'TASK'
    Independently review the following plan. Do not edit files. Report concrete risks, evidence and proposed changes.
    [Include the goal, constraints, plan, relevant paths and specific questions.]
    TASK

Share only relevant context. Keep reviews independent and read-only unless the user directs otherwise. For other tasks specify the authorized scope. Return findings only on request, including when the original user explicitly requested automatic return. Otherwise leave them for discussion.

For an existing destination run python3 "$HELPER" list to see titles, addresses and spaces. Use send --to 'title fragment' or send --to t7 for a clearly identified session. Ask if ambiguous. For the recorded origin of a fresh handoff use

    python3 "$HELPER" send --back <<'TASK'
    [Summarize accepted findings, exclusions and what the user wants the recipient to do next.]
    TASK

Sending submits immediately by default. Report the destination and outcome. Without --queue, if the destination is busy or blocked, report that delivery is pending user action and nothing was queued. Pass --queue (optionally with --wait-idle SECONDS) when automatic deferred delivery is requested; if the helper returns status "queued", report that delivery is queued for when the destination is idle and do not resend. Use python3 "$HELPER" queue to inspect pending or failed deliveries and python3 "$HELPER" flush to resume pending queues. Never force delivery or retry an uncertain send. Launch success alone does not establish review completion.
