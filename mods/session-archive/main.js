import { View, div, svg } from "gpui-kit";
import { h_flex, v_flex, InputState, Input } from "gpui-base";
import { exec, home, notify, panes, run, spaces, terminals, theme, window, checking, props, closeOverlay } from "herdr";

const ARCHIVE_NAME = "Archive";

function idFromTerminal(terminal) {
  const argv = [...(terminal.foreground?.argv ?? []), ...(terminal.argv ?? [])];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--session-id" || argv[i] === "--resume" || argv[i] === "-r") return argv[i + 1] ?? null;
  }
  return null;
}

function resumeId(session) {
  return session.resumeId || session.taskId;
}

function dateLabel(value) {
  if (!value) return "";
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? "" : d.toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
}

function basename(path) {
  if (!path) return "Home";
  return path.replace(/\/+$/, "").split("/").pop() || path;
}

export default class SessionArchive extends View {
  init(_props, cx) {
    this.query = InputState.new({ value: "", placeholder: "Search sessions, projects, branches, or folders" });
    this.query.on("change", (_e, cx) => cx.notify());
    this.sessions = [];
    this.loading = true;
    this.failed = null;
    this.handle = cx.focus_handle();
    if (checking()) return;
    cx.timer.every(30000, (cx) => this.refresh(cx));
    this.refresh(cx);
  }

  async refresh(cx) {
    if (this.loading && this.sessions.length) return;
    this.loading = true;
    cx.notify();
    const listed = async (source) => {
      const result = await exec("copilot", ["sessions", "list", source, "--json", "--limit", "100"], { cwd: home(), timeout: 30000 });
      if (result.code !== 0) throw new Error((result.stderr || result.stdout || source).trim());
      return JSON.parse(result.stdout || "{}").sessions ?? [];
    };
    try {
      const index = exec("sqlite3", [
        "-readonly", "-json", `${home()}/.copilot/session-store.db`,
        "SELECT id AS resumeId, NULL AS taskId, summary AS name, created_at AS createdAt, updated_at AS modifiedAt, cwd, repository, branch, 'local' AS source FROM sessions ORDER BY updated_at DESC",
      ], { cwd: home(), timeout: 30000 }).then((result) => {
        if (result.code !== 0) throw new Error((result.stderr || result.stdout || "local index").trim());
        return JSON.parse(result.stdout || "[]");
      });
      let remoteFailure = null;
      const remote = listed("--remote").catch((e) => {
        remoteFailure = String(e.message ?? e);
        return [];
      });
      const lists = await Promise.all([index, listed("--local"), remote]);
      const claude = await exec("python3", [`${home()}/.config/herdr-app/mods/session-archive/claude_sessions.py`], { cwd: home(), timeout: 30000 });
      if (claude.code === 0) {
        lists.push(JSON.parse(claude.stdout || "{}").sessions ?? []);
      }
      const byId = new Map();
      for (const session of lists.flat()) {
        const key = resumeId(session) || `${session.source}:${session.name}:${session.modifiedAt}`;
        if (!byId.has(key) || new Date(session.modifiedAt ?? 0) > new Date(byId.get(key).modifiedAt ?? 0)) byId.set(key, session);
      }
      this.sessions = [...byId.values()].sort((a, b) => String(b.modifiedAt).localeCompare(String(a.modifiedAt)));
      this.failed = remoteFailure ? `Remote sessions unavailable: ${remoteFailure}` : null;
    } catch (e) {
      this.failed = String(e.message ?? e);
    } finally {
      this.loading = false;
      cx.notify();
    }
  }

  live() {
    const live = new Map();
    for (const terminal of terminals()) {
      const id = idFromTerminal(terminal);
      if (id && terminal.state === "live") live.set(id, terminal);
    }
    return live;
  }

  filtered() {
    const q = this.query.value().trim().toLowerCase();
    if (!q) return this.sessions;
    return this.sessions.filter((session) => [
      session.name, session.cwd, session.repository, session.branch, session.source, resumeId(session),
    ].some((value) => String(value ?? "").toLowerCase().includes(q)));
  }

  open(session) {
    const id = resumeId(session);
    if (!id) {
      notify({ title: "Session cannot be resumed", body: "Copilot did not return a resume ID or task ID.", level: "error" });
      return;
    }
    const live = this.live().get(id);
    if (live) {
      run("pane.focus", { terminal: live.address });
      return;
    }
    const argv = session.source === "claude" ? ["claude", "--resume", id] : ["copilot", "--resume", id];
    const folder = session.cwd || home();
    const space = spaces().find((candidate) => candidate.folder === folder
      || panes().some((pane) => pane.cwd === folder && spaces().some((owner) => owner.id === candidate.id && owner.tabs.some((tab) => tab.id === pane.tab))));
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

  render() {
    const t = theme();
    const sessions = this.filtered();
    const live = this.live();
    const width = window()?.width ?? 900;
    const title = h_flex().h(44).px(16).items_center().gap(10).border_b(1).border_color(t.border)
      .child(svg("mods/workspace-chrome/clock.svg").size(16).text_color(t.accent))
      .child(div().text_size(15).font_bold().child("Session Archive"))
      .child(div().flex_1())
      .child(div().text_size(11).text_color(t.dim).child(`${sessions.length} of ${this.sessions.length}`))
      .child(div().id("archive-refresh").px(8).py(4).rounded(5).cursor_pointer().text_size(11).text_color(t.muted)
        .hover((s) => s.bg(t.hover)).on_click((_e, cx) => this.refresh(cx)).child("Refresh"))
      .when(Boolean(props()?.overlay), (el) => el.child(div().id("archive-close").px(7).py(3).rounded(5).cursor_pointer()
        .text_color(t.dim).hover((s) => s.bg(t.hover)).tooltip("Close").on_click(() => closeOverlay(props().overlay)).child("×")));
    const rows = sessions.map((session) => {
      const id = resumeId(session);
      const current = id ? live.get(id) : null;
      const name = session.name || id || "Unnamed session";
      return h_flex().id(`session-${id || name}`).flex_none().min_h(44).px(14).py(7).gap(10).items_center()
        .border_b(1).border_color(t.border).hover((s) => s.bg(t.hover))
        .child(svg(session.source === "claude" ? "icons/claude.svg" : session.source === "remote" ? "icons/gh.svg" : "icons/copilot.svg").size(15).flex_none().text_color(t.muted))
        .child(v_flex().flex_1().min_w(0).gap(2)
          .child(div().truncate().text_size(12).font_medium().text_color(current ? t.foreground : t.foreground).child(name))
          .child(div().truncate().text_size(10.5).text_color(t.dim)
            .child([basename(session.repository || session.cwd), session.branch, dateLabel(session.modifiedAt), session.source].filter(Boolean).join(" · "))))
        .when(Boolean(current), (el) => el.child(div().px(7).py(2).rounded(4).bg(t.working + "22").text_size(10).text_color(t.working).child("Live")))
        .child(div().id(`open-${id || name}`).px(9).py(4).rounded(5).cursor_pointer().text_size(11)
          .bg(id ? t.raised : t.chrome).text_color(id ? t.foreground : t.dim)
          .when(Boolean(id), (el) => el.hover((s) => s.bg(t.selected)).on_click(() => this.open(session)))
          .child(current ? "Focus" : "Resume"));
    });
    return v_flex().id("session-archive").track_focus(this.handle).size_full().bg(t.chrome).text_color(t.foreground)
      .on_key_down((e, cx) => {
        if (e.key === "escape" && props()?.overlay) closeOverlay(props().overlay);
        else return;
        cx.stop_propagation();
      })
      .child(title)
      .child(h_flex().px(14).py(10).gap(8).items_center().border_b(1).border_color(t.border)
        .child(Input.new(this.query).flex_1().px(9).py(6).rounded(6).border_1().border_color(t.input).bg(t.surface).text_size(12))
        .when(Boolean(this.failed), (el) => el.child(div().max_w(width * 0.35).truncate().tooltip(this.failed).text_size(11).text_color(t.blocked).child(this.failed))))
      .child(v_flex().flex_1().min_h(0).overflow_y_scrollbar()
        .when(this.loading && !this.sessions.length, (el) => el.child(div().p(20).text_size(12).text_color(t.dim).child("Loading sessions…")))
        .when(!this.loading && !sessions.length, (el) => el.child(div().p(20).text_size(12).text_color(t.dim).child(this.sessions.length ? "No matching sessions" : "No saved sessions")))
        .children(rows))
      .child(h_flex().h(28).px(14).items_center().text_size(10.5).text_color(t.dim).border_t(1).border_color(t.border)
        .child(`${ARCHIVE_NAME} keeps history searchable; Resume opens the session in a matching space or creates one.`));
  }
}
