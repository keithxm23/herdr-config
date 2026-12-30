import { View, div, svg } from "gpui-kit";
import { h_flex, v_flex, InputState, Input } from "gpui-base";
import { theme, window, checking, props, closeOverlay } from "herdr";
import { loadSessions, liveSessions, liveTerminalFor, openSession, resumeId, sessionAgent } from "./archive-data.js";

const ARCHIVE_NAME = "Archive";
const ICON = { codex: "icons/codex.svg", claude: "icons/claude.svg", antigravity: "icons/antigravity.svg", remote: "icons/gh.svg" };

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
    this.loading = false;
    this.failed = null;
    this.handle = cx.focus_handle();
    if (checking()) return;
    this.refresh(cx);
  }

  async refresh(cx) {
    if (this.loading) return;
    this.loading = true;
    cx.notify();
    try {
      const result = await loadSessions();
      this.sessions = result.sessions;
      this.failed = result.warning;
    } catch (e) {
      this.failed = String(e.message ?? e);
    } finally {
      this.loading = false;
      cx.notify();
    }
  }

  live() {
    return liveSessions();
  }

  filtered() {
    const q = this.query.value().trim().toLowerCase();
    if (!q) return this.sessions;
    return this.sessions.filter((session) => [
      session.name, session.cwd, session.repository, session.branch, session.source, sessionAgent(session),
      session.source === "antigravity" ? "agy" : null, resumeId(session),
    ].some((value) => String(value ?? "").toLowerCase().includes(q)));
  }

  async open(session, cx) {
    if (!await openSession(session)) return;
    if (session.source === "codex") {
      session.archived = false;
      if (props()?.overlay) closeOverlay(props().overlay);
      else cx.notify();
    }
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
      const current = id && !session.archived ? liveTerminalFor(session, live) : null;
      const name = session.name || id || "Unnamed session";
      return h_flex().id(`session-${id || name}`).flex_none().min_h(44).px(14).py(7).gap(10).items_center()
        .border_b(1).border_color(t.border).hover((s) => s.bg(t.hover))
        .child(svg(ICON[session.source] ?? "icons/copilot.svg").size(15).flex_none().text_color(t.muted))
        .child(v_flex().flex_1().min_w(0).gap(2)
          .child(div().truncate().text_size(12).font_medium().text_color(current ? t.foreground : t.foreground).child(name))
          .child(div().truncate().text_size(10.5).text_color(t.dim)
            .child([basename(session.repository || session.cwd), session.branch, dateLabel(session.modifiedAt),
              sessionAgent(session), session.archived ? "Archived" : null].filter(Boolean).join(" · "))))
        .when(Boolean(current), (el) => el.child(div().px(7).py(2).rounded(4).bg(t.working + "22").text_size(10).text_color(t.working).child("Live")))
        .child(div().id(`open-${id || name}`).px(9).py(4).rounded(5).cursor_pointer().text_size(11)
          .bg(id ? t.raised : t.chrome).text_color(id ? t.foreground : t.dim)
          .when(Boolean(id), (el) => el.hover((s) => s.bg(t.selected)).on_click((_e, cx) => cx.spawn(cx => this.open(session, cx))))
          .child(current ? "Focus" : session.archived ? "Unarchive and resume" : "Resume"));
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
