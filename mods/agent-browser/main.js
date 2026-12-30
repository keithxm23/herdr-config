import { View, div, image, svg } from "gpui-kit";
import { h_flex, v_flex, Input, InputState } from "gpui-base";
import { agents, checking, hc, home, layout, nextCommand, notify, readTextFile, run, shared, terminals, theme } from "herdr";
import { liveSessions, liveTerminalFor, loadSessions, openSession, resumeId, sessionAgent } from "./archive-data.js";
import { CodexUsage, isCodex, USAGE_TIP } from "./codex-usage.js";

const STACK = "main";
const TRANSCRIPT = "transcript";
const BROWSER = "agents-browser";
const POLL_MS = 15000;
const ARCHIVE_CACHE = "agent-browser.archive";
const COLORS = {
  ansi1: "#d9649a",
  ansi2: "#3fae6a",
  ansi3: "#e3814f",
  ansi4: "#5b8def",
  ansi5: "#8b7cf6",
  ansi6: "#22a99a",
};
const LABEL = { blocked: "Needs you", done: "Done", working: "Working", idle: "Idle" };

// A space's avatar color, as the spaces sidebar draws its lettered square.
function spaceColor(id) {
  const token = shared("space.colors")?.[id] ?? "ansi6";
  return COLORS[token] ?? token;
}

// Most recently active first: the last state change (started, finished, needs you), then seq.
function byRecent(a, b) {
  return (b.since ?? 0) - (a.since ?? 0) || b.seq - a.seq;
}

// Agents split by space, most recent first. The space whose latest agent is most recent leads.
function bySpace(sorted) {
  const groups = new Map();
  for (const a of sorted) {
    if (!groups.has(a.space)) groups.set(a.space, { id: a.space, name: a.space_name, agents: [] });
    groups.get(a.space).agents.push(a);
  }
  return [...groups.values()].sort((a, b) => byRecent(a.agents[0], b.agents[0]));
}

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

function parseJson(value) {
  try { return JSON.parse(value); } catch { return {}; }
}

function modelFromText(text) {
  const id = text.match(/\b(mai-code-\d+(?:-\w+)?|gpt-\d+(?:\.\d+)?-[a-z][\w.-]*|claude-(?:opus|sonnet|haiku)-\d+(?:[.-]\d+)+)\b/i)?.[1];
  if (id) return id.toLowerCase().replaceAll(".", "-");
  return text.match(/\b(MAI Code \d+|Copilot Fusion|Claude (?:Opus|Sonnet|Haiku) \d+(?:\.\d+)?|GPT-\d+(?:\.\d+)?(?: [A-Za-z]+)?)\b/i)?.[1] ?? null;
}

function effortFromText(text) {
  return text.match(/\b(?:effort|reasoning)\s*[:=]?\s*(xhigh|high|medium|low|max)\b/i)?.[1] ?? null;
}

function usageFromText(text) {
  const aic = [...text.matchAll(/\bSession:\s*((?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?)\s*AIC\s+used\b/gi)].pop()?.[1];
  const tokens = text.match(/\b(?:save|saved|uses?|used|context)?\s*([\d,.]+[kmb]?)\s+tokens\b/i)?.[1];
  const cooked = text.match(/\bCooked for\s+((?:\d+d\s+)?(?:\d+h\s+)?(?:\d+m\s+)?(?:\d+s))/i)?.[1]?.trim();
  let usage = tokens ? `${tokens} tokens` : null;
  if (aic) {
    const credits = Number(aic.replaceAll(",", ""));
    const usd = credits / 100;
    const dollars = usd > 0 && usd < 0.01 ? "<$0.01" : `$${usd.toFixed(2)}`;
    usage = Number.isFinite(usd) ? `${aic} AIC · ${dollars}` : `${aic} AIC`;
  }
  return {
    usage,
    elapsed: cooked ? `${cooked}` : null,
  };
}

function helperSnippet(text, terminal) {
  const clean = String(text ?? "").replace(/\r/g, "").split("\n").map(line =>
    line.replace(/[┃╻╹▀▄╺╴]+/g, " ").replace(/\s+/g, " ").trim()
  ).filter(line =>
    line
    && !/^(?:❯|● Working|Session:|~\/|.*ctrl\+c interrupt$|.*\/ commands|.*help · tab next tab)/.test(line)
    && !/^[·•] (?:Searched|Ran |Read |Thought for|Deleted |Created |Updated )/.test(line)
  );
  const latest = clean.slice(-3).join(" ");
  return latest || terminal?.report || terminal?.title || "Waiting for activity";
}

function duration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return "unknown";
  const seconds = Math.floor(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours}h` : `${Math.floor(hours / 24)}d`;
}

function dateLabel(value) {
  if (!value) return "Unknown";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "Unknown";
  return date.toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
}

function title(a) {
  const raw = (a.title ?? "").replace(/^(?:\[ [!.] \] |[✋⏳]️?(?=\s)|(?!(?:\p{Emoji}️|[#*]⃣))[^\p{L}\p{N}\p{Ps}\p{Pi}\p{Emoji_Presentation}])+/u, "").trim();
  return raw && raw !== a.program?.name && !/^[~/]/.test(raw) ? raw : a.tab_name || a.program?.name || "Agent";
}

function select(child) {
  run("layout.select", { stack: STACK, child });
}

function appIcon(program, size, color) {
  if (!program?.icon) return div().size(size).rounded(8).bg(color + "22");
  return program.tint
    ? svg(program.icon).size(size).flex_none().text_color(color)
    : image(program.icon).size(size).flex_none();
}

export default class AgentBrowser extends View {
  init(_props, cx) {
    this.settings = { copilot: {}, claude: {} };
    this.meta = new Map();
    this.codexUsage = new CodexUsage();
    this.reading = false;
    this.archived = [];
    try {
      const cached = JSON.parse(localStorage.getItem(ARCHIVE_CACHE) ?? "{}");
      if (Array.isArray(cached.sessions)) this.archived = cached.sessions;
    } catch {}
    this.archivedOpen = localStorage.getItem("agent-browser.archivedOpen") === "true";
    this.archiveLoading = false;
    this.archiveLoaded = this.archived.length > 0;
    this.archiveFailed = null;
    this.archiving = new Set();
    this.archiveQuery = InputState.new({ value: "", placeholder: "Search archived sessions, projects, branches, or folders" });
    this.archiveQuery.on("change", (_e, cx) => cx.notify());
    try {
      this.expandedHelpers = new Set(JSON.parse(localStorage.getItem("agent-browser.helpers") ?? "[]"));
    } catch {
      this.expandedHelpers = new Set();
    }
    this.helperMeta = new Map();
    if (checking()) return;
    this.refresh(cx);
    if (this.archivedOpen) this.refreshArchive(cx);
    cx.timer.every(POLL_MS, cx => this.refresh(cx));
    cx.spawn(async cx => {
      for (;;) {
        const command = await nextCommand();
        if (command === "open") {
          select(BROWSER);
          if (this.archivedOpen) this.refreshArchive(cx);
        }
        else if (command === "close") select(TRANSCRIPT);
        cx.notify();
      }
    });
  }

  refresh(cx) {
    if (this.reading) return;
    this.reading = true;
    cx.spawn(async cx => {
      try {
        const current = agents();
        const all = terminals();
        const codex = this.codexUsage.refresh(current, all);
        const [copilot, claude] = await Promise.all([
          readTextFile(`${home()}/.copilot/settings.json`).catch(() => ""),
          readTextFile(`${home()}/.claude/settings.json`).catch(() => ""),
        ]);
        this.settings = { copilot: parseJson(copilot), claude: parseJson(claude) };
        await Promise.all(current.map(async a => {
          const result = await hc(["read", a.address, "--lines", "80"]).catch(() => null);
          const text = result?.code === 0 ? String(result.stdout ?? "") : "";
          const previous = this.meta.get(a.address) ?? {};
          this.meta.set(a.address, {
            model: modelFromText(text) ?? previous.model ?? null,
            effort: effortFromText(text) ?? previous.effort ?? null,
            ...usageFromText(text),
          });
        }));
        await Promise.all([codex, this.refreshHelpers(all, cx)]);
        const listed = new Set(current.map(a => a.address));
        for (const address of this.meta.keys()) if (!listed.has(address)) this.meta.delete(address);
      } finally {
        this.reading = false;
        cx.notify();
      }
    });
  }

  details(a) {
    const app = a.app || a.program?.key || "";
    const isCopilot = app === "copilot" || /copilot/i.test(a.program?.name || "");
    const isClaude = app === "claude-code" || /claude/i.test(a.program?.name || "");
    const settings = isCopilot ? this.settings.copilot : isClaude ? this.settings.claude : {};
    const meta = this.meta.get(a.address) ?? {};
    return {
      model: meta.model ?? (settings.model && settings.model !== "auto" ? String(settings.model) : null),
      effort: meta.effort ?? settings.effortLevel ?? settings.reasoning_effort ?? settings.env?.CLAUDE_CODE_EFFORT_LEVEL ?? null,
      usage: meta.usage ?? null,
      elapsed: meta.elapsed ?? null,
    };
  }

  helperTree(all, address, seen = new Set()) {
    if (seen.has(address)) return [];
    seen.add(address);
    return all.filter(terminal => terminal.state === "live" && terminal.parent === address).flatMap(terminal => [
      terminal,
      ...this.helperTree(all, terminal.address, seen),
    ]);
  }

  async refreshHelpers(all, cx) {
    const listed = new Set(agents().map(agent => agent.address));
    const helpers = [...this.expandedHelpers].flatMap(address => this.helperTree(all, address));
    const unique = new Map(helpers.map(helper => [helper.address, helper]));
    await Promise.all([...unique.values()].map(async helper => {
      const result = await hc(["read", helper.address, "--json"]).catch(() => null);
      let text = "";
      if (result?.code === 0) {
        try { text = JSON.parse(String(result.stdout ?? "{}")).text ?? ""; } catch { text = String(result.stdout ?? ""); }
      }
      const previous = this.helperMeta.get(helper.address) ?? {};
      this.helperMeta.set(helper.address, {
        snippet: helperSnippet(text, helper) || previous.snippet,
        at: Date.now(),
      });
    }));
    const kept = new Set([...unique.keys()]);
    for (const address of this.expandedHelpers) if (!listed.has(address)) this.expandedHelpers.delete(address);
    for (const address of this.helperMeta.keys()) if (!kept.has(address)) this.helperMeta.delete(address);
    cx.notify();
  }

  toggleHelpers(address, all, cx) {
    if (this.expandedHelpers.has(address)) {
      this.expandedHelpers.delete(address);
    } else {
      this.expandedHelpers.add(address);
      this.refreshHelpers(all, cx);
    }
    localStorage.setItem("agent-browser.helpers", JSON.stringify([...this.expandedHelpers]));
    cx.notify();
  }

  refreshArchive(cx) {
    if (this.archiveLoading) return;
    this.archiveLoading = true;
    cx.notify();
    loadSessions({ includeRemote: false, includeLocalList: false, archivedCodexOnly: true, limit: 100 }).then(result => {
      this.archived = result.sessions;
      this.archiveFailed = result.warning;
      this.archiveLoaded = true;
      try {
        localStorage.setItem(ARCHIVE_CACHE, JSON.stringify({ at: Date.now(), sessions: result.sessions }));
      } catch {}
    }).catch(e => {
      this.archiveFailed = String(e.message ?? e);
      this.archiveLoaded = true;
    }).finally(() => {
      this.archiveLoading = false;
      cx.notify();
    });
  }

  async archive(a, cx) {
    if (this.archiving.has(a.address)) return;
    this.archiving.add(a.address);
    cx.notify();
    try {
      if (isCodex(a)) {
        select(TRANSCRIPT);
        run("pane.focus", { terminal: a.address });
        const result = await hc(["send", "--if", "idle", a.address, "--", "/archive"]);
        if (result.code !== 0) throw new Error((result.stderr || result.stdout || "Could not open Codex’s archive confirmation").trim());
      } else {
        const result = await hc(["send", ...(a.status === "idle" ? ["--if", "idle"] : []), a.address, "--", "/exit"]);
        if (result.code !== 0) throw new Error((result.stderr || result.stdout || "Could not archive session").trim());
        notify({
          title: "Session archived",
          body: `${a.program?.name || "Agent"} session remains available below.`,
          level: "success",
        });
        cx.timer.after(1500, cx => this.refreshArchive(cx));
      }
    } catch (e) {
      notify({ title: "Archive failed", body: String(e.message ?? e), level: "error" });
    } finally {
      this.archiving.delete(a.address);
      cx.notify();
    }
  }

  archivedRows() {
    const live = liveSessions();
    const inactive = this.archived.filter(session => {
      const id = resumeId(session);
      return id && !session.active && (session.archived || !liveTerminalFor(session, live));
    });
    const query = this.archiveQuery.value().trim().toLowerCase();
    if (!query) return inactive;
    return inactive.filter(session => {
      return [
        session.name,
        session.cwd,
        session.repository,
        session.branch,
        session.source,
        sessionAgent(session),
        session.source === "antigravity" ? "agy" : null,
        resumeId(session),
      ].some(value => String(value ?? "").toLowerCase().includes(query));
    });
  }

  statusMark(t, value) {
    if (value === "blocked") return h_flex().h(22).px(9).rounded(6).items_center().bg(t.blocked + "26")
      .text_size(11).font_semibold().text_color(t.blocked).child("Needs you");
    const slot = h_flex().size(18).items_center().justify_center();
    if (value === "working") return slot.child(svg("mods/workspace-chrome/spinner.svg").size(14).text_color(t.working).spin(900));
    return slot.child(div().size(8).rounded_full().when(value === "done", el => el.bg(t.done))
      .when(value === "idle", el => el.border_1().border_color(t.idle ?? t.dim)));
  }

  chip(t, value, color = null) {
    return div().flex_none().px(7).py(3).rounded(5).bg(color ? color + "26" : t.raised)
      .text_size(11).text_color(color ?? t.muted).child(value);
  }

  group(t, g, all, now) {
    const color = spaceColor(g.id);
    return h_flex()
      .id(`agent-space-${g.id}`)
      .w_full().p(12).gap(14).items_start().flex_wrap()
      .rounded(14).border_2().border_color(color).bg(color + "24")
      .accessibility_label(g.name)
      .children(g.agents.map(a => this.card(t, a, all, now)));
  }

  card(t, a, all, now) {
    const detail = this.details(a);
    const codex = isCodex(a);
    const usage = codex ? this.codexUsage.label(all.find(terminal => terminal.address === a.address)) : detail.usage;
    const kids = this.helperTree(all, a.address);
    const blockedKids = kids.filter(k => k.status === "error").length;
    const machine = a.address.includes("/") ? a.address.split("/")[0] : "This computer";
    const age = a.since == null ? "unknown" : duration(now - a.since);
    const name = title(a);
    const stateTone = a.status === "blocked" ? t.blocked : a.status === "done" ? t.done : a.status === "working" ? t.working : t.idle ?? t.dim;
    return v_flex()
      .id(`agent-card-${a.address}`)
      .w(326).min_w(280).flex_none().p(14).gap(12).rounded(12).border_1()
      .border_color(a.focused ? t.accent : t.border).bg(a.focused ? t.selected : t.surface)
      .tab_index(0).role("button").focus(s => s.border_color(t.accent))
      .accessibility_label(`Open ${name} in ${a.space_name}`)
      .hover(s => s.bg(t.hover).border_color(stateTone))
      .cursor_pointer()
      .on_click(() => {
        select(TRANSCRIPT);
        run("pane.focus", { pane: a.pane });
      })
      .child(h_flex().gap(11).items_center()
        .child(h_flex().size(38).flex_none().items_center().justify_center().rounded(10).bg(t.raised)
          .child(appIcon(a.program, 24, t.foreground)))
        .child(v_flex().flex_1().min_w(0).gap(3)
          .child(div().truncate().font_semibold().text_size(14).text_color(t.foreground).tooltip(name).child(name))
          .child(div().truncate().text_size(12).text_color(t.muted).tooltip(a.space_name).child(a.space_name)))
        .child(this.statusMark(t, a.status)))
      .child(h_flex().gap(6).items_center().flex_wrap()
        .when(Boolean(detail.model), el => el.child(this.chip(t, detail.model)))
        .when(Boolean(detail.effort), el => el.child(this.chip(t, `${detail.effort} effort`)))
        .when(a.pinned, el => el.child(this.chip(t, "Pinned")))
        .child(h_flex()
          .id(`expand-helpers-${a.address}`).flex_none().h(22).px(7).gap(4).items_center().rounded(5)
          .bg(kids.length && blockedKids ? t.blocked + "26" : t.raised)
          .text_size(11).text_color(kids.length && blockedKids ? t.blocked : t.dim)
          .when(kids.length > 0, el => el.cursor_pointer().hover(s => s.bg(t.hover).text_color(t.foreground)))
          .tooltip(kids.length ? "Show sub-agents" : "This session has no live sub-agents")
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .on_click((_e, cx) => {
            cx.stop_propagation();
            if (kids.length) this.toggleHelpers(a.address, all, cx);
          })
          .when(kids.length > 0, el => el.child(svg(
            `mods/workspace-chrome/chevron-${this.expandedHelpers.has(a.address) ? "down" : "right"}.svg`,
          ).size(11)))
          .child(`${kids.length} helper${kids.length === 1 ? "" : "s"}`)))
      .child(v_flex().gap(6).pt(2)
        .child(this.metric(t, "Program", a.program?.name || "Agent"))
        .child(this.metric(t, "Machine", machine))
        .child(this.metric(t, "Tab", a.tab_name || String(a.tab_index + 1)))
        .child(this.metric(t, `${LABEL[a.status]} for`, age))
        .when(Boolean(detail.elapsed), el => el.child(this.metric(t, "Last run", detail.elapsed)))
        .when(Boolean(usage), el => el.child(this.metric(t, "Usage", usage, codex ? USAGE_TIP : usage))))
      .when(kids.length > 0 && this.expandedHelpers.has(a.address), el => el.child(v_flex()
        .gap(4).pt(10).border_t(1).border_color(t.border)
        .children(kids.map(kid => this.helperRow(t, kid)))))
      .when((a.status === "idle" && (a.app === "copilot" || a.app === "claude-code"))
        || (a.app === "antigravity" && !a.address.includes("/") && (a.status === "idle" || a.status === "done"))
        || (codex && !a.address.includes("/") && (a.status === "idle" || a.status === "done")), el => el.child(
        h_flex().id(`archive-agent-${a.address}`).h(30).px(10).gap(7).items_center().justify_center().rounded(7)
          .bg(t.raised).text_size(12).text_color(this.archiving.has(a.address) ? t.dim : t.muted)
          .cursor_pointer().hover(s => s.bg(t.hover).text_color(t.foreground))
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .on_click((_e, cx) => {
            cx.stop_propagation();
            this.archive(a, cx);
          })
          .child(svg("mods/workspace-chrome/archive.svg").size(13))
          .child(this.archiving.has(a.address) ? "Archiving…" : "Archive session")));
  }

  helperRow(t, helper) {
    const listed = new Map(agents().map(agent => [agent.address, agent]));
    const current = listed.get(helper.address);
    const status = helper.status === "error" ? "blocked" : helper.status === "done" ? "done" : helper.status ?? "working";
    const tone = status === "blocked" ? t.blocked : status === "done" ? t.done : status === "idle" ? t.idle ?? t.dim : t.working;
    const name = helper.name || helper.template || helper.program?.name || helper.address;
    const snippet = this.helperMeta.get(helper.address)?.snippet || helper.report || helper.title || "Reading activity…";
    return h_flex().id(`agent-helper-${helper.address}`).min_h(48).px(9).py(7).gap(8).items_start().rounded(7)
      .bg(t.background).hover(s => s.bg(t.hover)).cursor_pointer()
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => {
        cx.stop_propagation();
        select(TRANSCRIPT);
        if (current) run("pane.focus", { terminal: helper.address });
        else run("terminal.peek", { terminal: helper.address });
      })
      .child(h_flex().size(18).pt(1).flex_none().items_start().justify_center().child(
        status === "working"
          ? svg("mods/workspace-chrome/spinner.svg").size(12).text_color(t.working).spin(900)
          : div().size(7).mt(3).rounded_full().bg(status === "blocked" ? t.blocked : status === "done" ? t.done : "transparent")
            .when(status === "idle", el => el.border_1().border_color(t.idle ?? t.dim))))
      .child(appIcon(helper.program, 16, t.muted))
      .child(v_flex().flex_1().min_w(0).gap(3)
        .child(h_flex().gap(6).items_center()
          .child(div().flex_1().min_w(0).truncate().text_size(11.5).font_medium().text_color(t.foreground).child(name))
          .child(div().flex_none().text_size(10).text_color(tone).child(status === "blocked" ? "needs you" : status)))
        .child(div().max_h(30).overflow_hidden().whitespace_normal().text_size(10.5).line_height("13px")
          .text_color(t.dim).tooltip(snippet).child(snippet)));
  }

  metric(t, label, value, tip = String(value)) {
    return h_flex().w_full().gap(10).items_center()
      .child(div().w(72).flex_none().text_size(11).text_color(t.dim).child(label))
      .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.muted).tooltip(tip).child(String(value)));
  }

  archiveTable(t) {
    const rows = this.archivedRows();
    const live = liveSessions();
    const total = this.archived.filter(session => {
      const id = resumeId(session);
      return id && !session.active && (session.archived || !liveTerminalFor(session, live));
    }).length;
    const heading = h_flex().id("archived-agents-toggle").h(42).px(18).gap(9).items_center().rounded_t(10)
      .bg(t.surface).border_b(1).border_color(t.border).cursor_pointer()
      .hover(s => s.bg(t.hover))
      .on_click((_e, cx) => {
        cx.stop_propagation();
        this.archivedOpen = !this.archivedOpen;
        localStorage.setItem("agent-browser.archivedOpen", String(this.archivedOpen));
        cx.notify();
        if (this.archivedOpen && !this.archiveLoading) cx.timer.after(0, cx => this.refreshArchive(cx));
      })
      .child(svg(`mods/workspace-chrome/chevron-${this.archivedOpen ? "down" : "right"}.svg`).size(13).text_color(t.dim))
      .child(div().font_medium().text_size(13).child("Archived agents"))
      .child(this.chip(t, this.archiveLoaded ? `${rows.length}${rows.length === total ? "" : ` / ${total}`}` : "…"))
      .child(div().flex_1())
      .when(this.archivedOpen, el => el.child(div().id("archived-agents-refresh")
        .px(7).py(3).rounded(5).text_size(11).text_color(t.dim).cursor_pointer()
        .hover(s => s.bg(t.selected).text_color(t.foreground))
        .on_click((_e, cx) => {
          cx.stop_propagation();
          this.refreshArchive(cx);
        })
        .child("Refresh")));
    if (!this.archivedOpen) return v_flex().mt(8).mx(18).mb(18).rounded(10).overflow_hidden().border_1().border_color(t.border).child(heading);
    const tableHead = h_flex().h(30).px(12).gap(10).items_center().bg(t.chrome).border_b(1).border_color(t.border)
      .text_size(10.5).font_semibold().text_color(t.dim)
      .child(div().flex_1().min_w(180).child("Session"))
      .child(div().w(90).flex_none().child("Agent"))
      .child(div().w(150).flex_none().child("Project"))
      .child(div().w(100).flex_none().child("Last active"))
      .child(div().w(88).flex_none().child("Action"));
    const tableRows = rows.map(session => {
      const id = resumeId(session);
      const project = (session.repository || session.cwd || "Home").replace(/\/+$/, "").split("/").pop() || "Home";
      const name = session.name || id || "Unnamed session";
      const agent = sessionAgent(session);
      return h_flex().id(`archived-agent-${id}`).min_h(40).px(12).py(6).gap(10).items_center()
        .border_b(1).border_color(t.border).text_size(11.5)
        .hover(s => s.bg(t.hover))
        .child(div().flex_1().min_w(180).truncate().tooltip(name).text_color(t.foreground).child(name))
        .child(div().w(90).flex_none().truncate().text_color(t.muted).child(agent))
        .child(div().w(150).flex_none().truncate().tooltip(String(session.repository || session.cwd || "Home")).text_color(t.muted).child(project))
        .child(div().w(100).flex_none().text_color(t.dim).child(dateLabel(session.modifiedAt)))
        .child(h_flex().w(88).flex_none()
          .child(div().id(`unarchive-${id}`).px(8).py(3).rounded(5).bg(t.raised).text_size(11)
            .text_color(t.foreground).cursor_pointer().hover(s => s.bg(t.selected))
            .on_click((_e, cx) => cx.spawn(async cx => {
              if (!await openSession(session)) return;
              if (session.source === "codex") {
                this.archived = this.archived.filter(entry => entry !== session);
                this.refreshArchive(cx);
              }
              select(TRANSCRIPT);
            })).child("Unarchive")));
    });
    return v_flex().mt(8).mx(18).mb(18).rounded(10).overflow_hidden().border_1().border_color(t.border)
      .child(heading)
      .child(h_flex().h(44).px(12).gap(8).items_center().border_b(1).border_color(t.border).bg(t.chrome)
        .child(svg("mods/workspace-chrome/search.svg").size(14).text_color(t.dim))
        .child(Input.new(this.archiveQuery).flex_1().min_w(0).h(30).px(9).rounded(6).border_1()
          .border_color(t.input).bg(t.surface).text_size(12).text_color(t.foreground)))
      .when(this.archiveFailed, el => el.child(div().px(12).py(8).text_size(11).text_color(t.blocked).child(this.archiveFailed)))
      .child(tableHead)
      .when(this.archiveLoading && !rows.length, el => el.child(div().p(14).text_size(12).text_color(t.dim).child("Loading archived agents…")))
      .when(!this.archiveLoading && !rows.length, el => el.child(div().p(14).text_size(12).text_color(t.dim)
        .child(total ? "No archived agents match your search" : "No archived agents")))
      .children(tableRows);
  }

  render() {
    const t = theme();
    const list = agents();
    const all = terminals();
    const now = Date.now();
    const sorted = [...list].sort(byRecent);
    const needs = sorted.filter(a => a.status === "blocked").length;
    const body = find(layout(), "main")?.active;
    if (body !== BROWSER) return div().size_full();
    return v_flex()
      .id("agent-browser")
      .size_full().min_h(0).bg(t.background).text_color(t.foreground)
      .child(h_flex().h(54).px(18).gap(12).flex_none().items_center().border_b(1).border_color(t.border)
        .child(h_flex().id("agent-browser-back").h(30).px(10).gap(7).items_center().rounded(7)
          .bg(t.raised).text_size(12).text_color(t.muted).cursor_pointer().hover(s => s.bg(t.hover).text_color(t.foreground))
          .on_click(() => select(TRANSCRIPT)).child(svg("mods/workspace-chrome/chevron-left.svg").size(13)).child("Back to chat"))
        .child(v_flex().flex_1().min_w(0).gap(1)
          .child(div().font_semibold().text_size(15).child("Agents"))
          .child(div().text_size(11.5).text_color(t.dim).child(
            `${sorted.length} active${needs ? ` · ${needs} need${needs === 1 ? "s" : ""} you` : ""}`)))
        .child(this.chip(t, "Live", t.done)))
      .when(sorted.length === 0, el => el.child(v_flex().flex_1().items_center().justify_center().gap(8)
        .child(appIcon({ icon: "mods/file-explorer/icons/agent.svg", tint: true }, 36, t.dim))
        .child(div().text_size(15).font_medium().child("No active agents"))
        .child(div().text_size(12.5).text_color(t.dim).child("Agents appear here when their CLI reports a live session."))))
      .when(sorted.length === 0, el => el.child(this.archiveTable(t)))
      .when(sorted.length > 0, el => el.child(div().id("agent-browser-scroll").flex_1().min_h(0).overflow_y_scrollbar().mode("hover")
        .child(v_flex().min_h(0)
          .child(v_flex().p(18).gap(14)
            .children(bySpace(sorted).map(g => this.group(t, g, all, now))))
          .child(this.archiveTable(t)))));
  }
}
