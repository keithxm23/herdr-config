import { exists } from "fs/promises";
import { appHome, exec, home, notify, panes, run, spaces, terminals } from "herdr";

const opening = new Set();

export function sessionAgent(session) {
  return { codex: "Codex", claude: "Claude", remote: "Copilot Cloud" }[session.source] ?? "Copilot";
}

export function idFromTerminal(terminal) {
  try {
    const task = JSON.parse(terminal.labels?.["powertools.tasks"] ?? "null");
    if (task?.kind === "codex" && task.pid === terminal.foreground?.pid && task.session) return task.session;
  } catch { /* A terminal can have an old or missing label. */ }
  for (const args of [terminal.foreground?.argv ?? [], terminal.argv ?? []]) {
    const resume = args.findIndex(arg => arg === "resume");
    if (resume > 0 && args.slice(0, resume).some(arg => /(?:^|[\\/])codex(?:\.js|\.exe)?$/i.test(arg))) {
      const id = args[resume + 1];
      if (id && !id.startsWith("-")) return id;
    }
  }
  const argv = [...(terminal.foreground?.argv ?? []), ...(terminal.argv ?? [])];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--session-id" || argv[i] === "--resume" || argv[i] === "-r") return argv[i + 1] ?? null;
  }
  return null;
}

export function resumeId(session) {
  return session.resumeId || session.taskId;
}

function basename(path) {
  if (!path) return "Home";
  return path.replace(/\/+$/, "").split("/").pop() || path;
}

export function liveSessions() {
  const live = new Map();
  for (const terminal of terminals()) {
    if (terminal.state !== "live") continue;
    const id = idFromTerminal(terminal);
    if (id) live.set(id, terminal);
  }
  return live;
}

async function codexSessions(scope, value) {
  const result = await exec("node", [`${appHome()}/mods/session-archive/codex-sessions.mjs`, scope, String(value)], {
    cwd: home(), timeout: 25_000,
  });
  if (result.code !== 0) throw new Error((result.stderr || result.stdout || "Codex session command failed").trim());
  return JSON.parse(result.stdout || "[]");
}

export async function loadSessions({ includeRemote = true, includeLocalList = true, archivedCodexOnly = false, limit = 500 } = {}) {
  const count = Math.max(1, Math.min(500, Number(limit) || 100));
  const listed = async source => {
    const result = await exec("copilot", ["sessions", "list", source, "--json", "--limit", String(count)], {
      cwd: home(), timeout: 30000,
    });
    if (result.code !== 0) throw new Error((result.stderr || result.stdout || source).trim());
    return JSON.parse(result.stdout || "{}").sessions ?? [];
  };
  const index = exec("sqlite3", [
    "-readonly", "-json", `${home()}/.copilot/session-store.db`,
    `SELECT id AS resumeId, NULL AS taskId, summary AS name, created_at AS createdAt, updated_at AS modifiedAt, cwd, repository, branch, 'local' AS source FROM sessions ORDER BY updated_at DESC LIMIT ${count}`,
  ], { cwd: home(), timeout: 30000 }).then(result => {
    if (result.code !== 0) throw new Error((result.stderr || result.stdout || "local index").trim());
    return JSON.parse(result.stdout || "[]");
  });
  const claude = exec("python3", [`${appHome()}/mods/session-archive/claude_sessions.py`], {
    cwd: home(), timeout: 30000,
  }).then(result => {
    if (result.code !== 0) throw new Error((result.stderr || result.stdout || "Claude session index failed").trim());
    return JSON.parse(result.stdout || "{}").sessions ?? [];
  });
  const codex = codexSessions(archivedCodexOnly ? "archived" : "all", count);
  const sources = [["Copilot index", index], ["Claude sessions", claude], ["Codex sessions", codex]];
  if (includeLocalList) sources.push(["Local Copilot sessions", listed("--local")]);
  if (includeRemote) sources.push(["Remote sessions", listed("--remote")]);
  const results = await Promise.allSettled(sources.map(([, promise]) => promise));
  const warnings = [];
  const byId = new Map();
  let codexList = [];
  for (const [i, result] of results.entries()) {
    if (result.status === "rejected") {
      warnings.push(`${sources[i][0]} unavailable: ${result.reason?.message ?? result.reason}`);
      continue;
    }
    if (sources[i][1] === codex) {
      codexList = result.value;
      continue;
    }
    for (const session of result.value) {
      const key = resumeId(session) || `${session.source}:${session.name}:${session.modifiedAt}`;
      if (!byId.has(key) || new Date(session.modifiedAt ?? 0) > new Date(byId.get(key).modifiedAt ?? 0)) {
        byId.set(key, session);
      }
    }
  }
  const newestFirst = (a, b) => String(b.modifiedAt).localeCompare(String(a.modifiedAt));
  return {
    sessions: [...[...byId.values()].sort(newestFirst).slice(0, count), ...codexList].sort(newestFirst),
    warning: warnings.join(" · ") || null,
  };
}

export async function openSession(session) {
  const id = resumeId(session);
  if (!id || opening.has(id)) return false;
  opening.add(id);
  try {
    const archivedCodex = session.source === "codex" && session.archived;
    if (archivedCodex) {
      await codexSessions("restore", id);
    } else {
      const live = liveSessions().get(id);
      if (live) {
        run("pane.focus", { terminal: live.address });
        return true;
      }
    }
    await launchSession(session, id);
    return true;
  } catch (error) {
    notify({
      title: "Session cannot be resumed",
      body: String(error.message ?? error),
      level: "error",
    });
    return false;
  } finally {
    opening.delete(id);
  }
}

async function launchSession(session, id) {
  const codex = session.source === "codex";
  const argv = codex ? ["codex", "resume", id]
    : [session.source === "claude" ? "claude" : "copilot", "--resume", id];
  let folder = session.cwd || home();
  if (codex && !await exists(folder)) folder = home();
  const allPanes = panes();
  const space = spaces().find(candidate => (!codex || !candidate.machine) && (candidate.folder === folder
    || allPanes.some(pane => pane.cwd === folder && candidate.tabs.some(tab => tab.id === pane.tab))));
  if (space) {
    run("tab.new", { space: space.id, name: session.name || "Resumed session", folder, argv, ...(codex ? { focus: true } : {}) });
    return;
  }
  run("space.new", {
    name: basename(folder),
    folder,
    tab: session.name || "Resumed session",
    argv,
    focus: true,
  });
}
