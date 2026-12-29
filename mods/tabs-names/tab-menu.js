import { div, svg } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { agents, closeOverlay, hc, keys, notify, panes, props, run, shared, theme, window } from "herdr";
import { archiveSession, archiveTargets } from "./tab-archive.mjs";
import { formatShortcut } from "./shortcut.js";

export default class TabMenu {
  init(cx) {
    this.at = 0;
    this.busy = false;
    this.handle = cx.focus_handle();
    this.handle.focus();
  }

  render() {
    const t = theme(), p = props(), { id, space } = p.tabMenu;
    const list = [
      { label: "Rename", icon: "square-pen", command: "tab.rename", act: () => run("tab.rename", { id }) },
      { label: "New tab", icon: "plus", command: "tab.new", act: () => run("tab.new", { space }) },
      ...archiveTargets(agents(), id, shared("names.hidden") === true).map(target => ({
        label: target.label, icon: "archive",
        archive: target.address,
      })),
      { label: "Close", icon: "x", command: "tab.close", separator: true, act: () => run("tab.close", { id }) },
    ];
    const choose = (row, cx) => {
      if (this.busy) return;
      if (!row.archive) { closeOverlay(p.overlay); row.act(); return; }
      this.busy = true;
      cx.notify();
      cx.spawn(async cx => {
        const wait = ms => new Promise(resolve => cx.timer.after(ms, () => resolve()));
        await archiveSession(row.archive, id, { agents, hc, panes, run, notify, wait });
        closeOverlay(p.overlay);
      });
    };
    return v_flex().id("tab-menu").track_focus(this.handle).w_full().min_h(0).p(5).bg(t.popover).text_size(12.8)
      .on_key_down((e, cx) => {
        if (e.key === "down") this.at = (this.at + 1) % list.length;
        else if (e.key === "up") this.at = (this.at + list.length - 1) % list.length;
        else if (e.key === "enter") { if (list[this.at]) choose(list[this.at], cx); }
        else if (e.key === "escape" && !this.busy) closeOverlay(p.overlay);
        else return;
        cx.notify();
      })
      .children(list.map((row, i) => v_flex()
        .when(row.separator, el => el.child(div().mx(7).my(4).h(1).bg(t.border)))
        .child(h_flex().id(`mi-${i}`).h(31).px(8).gap(9).rounded(7).items_center().justify_between().text_color(t.foreground)
          .when(i === this.at, el => el.bg(t.selected)).hover(s => s.bg(t.hover))
          .on_click((_e, cx) => choose(row, cx))
          .child(svg(`mods/workspace-chrome/${row.icon}.svg`).size(14).flex_none().text_color(t.muted))
          .child(div().flex_1().min_w(0).truncate().child(this.busy && row.archive ? "Archiving..." : row.label))
          .child(div().text_size(11).text_color(t.dim).child(row.command
            ? formatShortcut(keys().find(b => b.section === "global" && b.action === row.command)?.keys, window()?.platform === "macos")
            : "")))));
  }
}
