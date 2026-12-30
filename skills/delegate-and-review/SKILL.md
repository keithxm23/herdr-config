---
name: delegate-and-review
description: Plan in the current Herdr parent, delegate implementation to a visible Codex worker, then independently review results and recommend next steps. Use for explicit delegate-and-review requests or requests to run a visible worker and review its work.
---

Keep the current parent model. Investigate first and record a short plan, scope, exclusions, acceptance criteria and verification steps in the parent conversation. Identify the baseline, including existing user changes. Avoid concurrent edits to the worker's files.

Use the sibling agent-handoff helper by absolute path from the project directory. Set HELPER to that skill's scripts/handoff.py. Choose a unique short name. Pass `--model` when the user explicitly specifies a worker model and `--effort` when the user explicitly specifies a worker reasoning effort. Treat the two preferences independently and omit each unspecified flag so the worker uses its Codex configuration for that setting. Never infer effort from task complexity or substitute a different model, effort, or background session.

    python3 "$HELPER" worker --name verify-files <<'TASK'
    [Goal, relevant context, allowed paths and operations, plan, exclusions,
    expected evidence and tests. Specify any decisions reserved for the parent.]
    TASK

The helper targets the parent pane, opens an interactive right split and instructs the worker to return its report automatically. Report its address and task. End the launch turn promptly so the parent becomes idle and can receive the report. Never claim completion on launch. If startup is uncertain, inspect Herdr before considering another launch.

On return, match the worker and task against the plan. Treat reports as evidence to check. Inspect actual changes and outputs, independently run relevant checks, and compare against every acceptance criterion. For a scoped correction use the same helper with send --to ADDRESS and a quoted heredoc specifying fixes and explicitly requesting another automatic send --back --wait-idle 15 --queue. Stop if blocked, scope changes or a correction fails to resolve the issue. Keep the pane open. Summarize verified outcomes, gaps and recommended next steps. Preserve original authorization boundaries throughout.

If the parent is busy or blocked when a worker finishes, the helper queues the report in order and delivers it automatically once the parent becomes idle. Use python3 "$HELPER" queue to inspect pending or failed deliveries and python3 "$HELPER" flush to resume delivery if needed; if delivery failed, check the worker pane for its report. Do not force delivery or retry an uncertain send.
