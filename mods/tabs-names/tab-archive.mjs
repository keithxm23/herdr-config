export function archiveTargets(all, tab, hideNames = false) {
  const inTab = all.filter(a => a.tab === tab);
  return inTab.flatMap((a, index) => {
    const codex = a.app === "codex" && !a.address.includes("/") && (a.status === "idle" || a.status === "done");
    const agy = a.app === "antigravity" && !a.address.includes("/") && (a.status === "idle" || a.status === "done");
    const exit = (a.app === "copilot" || a.app === "claude-code") && a.status === "idle";
    if (!codex && !agy && !exit) return [];
    return [{
      address: a.address,
      label: inTab.length === 1 ? "Archive session" : `Archive ${index + 1}${!hideNames && (a.pane_name || a.title) ? `: ${a.pane_name || a.title}` : ""}`,
    }];
  });
}

export async function archiveSession(address, tab, { agents, hc, panes, run, notify, wait }) {
  const a = agents().find(a => a.address === address && a.tab === tab);
  if (!a || !archiveTargets([a], tab).length) {
    notify({ title: "Archive unavailable", body: "This session is no longer idle or available.", level: "error" });
    return;
  }
  try {
    const get = async () => {
      const result = await hc(["get", address, "--json"]);
      if (result.code !== 0) throw new Error((result.stderr || result.stdout || "Could not check the session").trim());
      return JSON.parse(result.stdout);
    };
    const before = await get();
    if (before.status?.app !== a.app || !["idle", "done"].includes(before.status?.state)) {
      throw new Error("The session is no longer idle or available.");
    }
    if (a.app === "codex") {
      run("layout.select", { stack: "main", child: "transcript" });
      run("pane.focus", { terminal: address });
    }
    const result = await hc(["send", ...(before.status.state === "idle" ? ["--if", "idle"] : []), address, "--", a.app === "codex" ? "/archive" : "/exit"]);
    if (result.code !== 0) throw new Error((result.stderr || result.stdout || "Could not send archive command").trim());
    if (a.app === "codex") {
      notify({ title: "Confirm archive", body: "Confirm the archive in the Codex session." });
      return;
    }
    for (let i = 0; i < 32; i++) {
      await wait(250);
      const current = await get();
      const pane = panes().find(p => p.pane === a.pane && p.tab === tab && p.terminal === address);
      if (!current.status && current.foreground?.pid && current.foreground.pid !== before.foreground?.pid && pane?.program?.shell) {
        run("pane.close", { pane: a.pane });
        notify({ title: "Session archived", body: "The session remains searchable in Session Archive.", level: "success" });
        return;
      }
    }
    notify({ title: "Archive requested", body: "The session has not exited yet; its tab was left open." });
  } catch (e) {
    notify({ title: "Archive failed", body: String(e.message ?? e), level: "error" });
  }
}
