import { exec, home, notify, panes, run, spaces, terminals } from "herdr";

export function idFromTerminal(terminal) {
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
    const id = idFromTerminal(terminal);
    if (id && terminal.state === "live") live.set(id, terminal);
  }
  return live;
}

export async function loadSessions({ includeRemote = true, includeLocalList = true, limit = 500 } = {}) {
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
  let remoteFailure = null;
  const remote = includeRemote ? listed("--remote").catch(e => {
    remoteFailure = String(e.message ?? e);
    return [];
  }) : Promise.resolve([]);
  const local = includeLocalList ? listed("--local") : Promise.resolve([]);
  const claude = exec("python3", [`${home()}/.config/herdr-app/mods/session-archive/claude_sessions.py`], {
    cwd: home(), timeout: 30000,
  });
  const lists = await Promise.all([index, local, remote]);
  const claudeResult = await claude;
  if (claudeResult.code === 0) lists.push(JSON.parse(claudeResult.stdout || "{}").sessions ?? []);
  const byId = new Map();
  for (const session of lists.flat()) {
    const key = resumeId(session) || `${session.source}:${session.name}:${session.modifiedAt}`;
    if (!byId.has(key) || new Date(session.modifiedAt ?? 0) > new Date(byId.get(key).modifiedAt ?? 0)) {
      byId.set(key, session);
    }
  }
  return {
    sessions: [...byId.values()]
      .sort((a, b) => String(b.modifiedAt).localeCompare(String(a.modifiedAt)))
      .slice(0, count),
    warning: remoteFailure ? `Remote sessions unavailable: ${remoteFailure}` : null,
  };
}

export function openSession(session) {
  const id = resumeId(session);
  if (!id) {
    notify({
      title: "Session cannot be resumed",
      body: "Copilot did not return a resume ID or task ID.",
      level: "error",
    });
    return;
  }
  const live = liveSessions().get(id);
  if (live) {
    run("pane.focus", { terminal: live.address });
    return;
  }
  const argv = session.source === "claude" ? ["claude", "--resume", id] : ["copilot", "--resume", id];
  const folder = session.cwd || home();
  const space = spaces().find(candidate => candidate.folder === folder
    || panes().some(pane => pane.cwd === folder && spaces().some(owner =>
      owner.id === candidate.id && owner.tabs.some(tab => tab.id === pane.tab))));
  if (space) {
    run("tab.new", { space: space.id, name: session.name || "Resumed session", folder, argv });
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
