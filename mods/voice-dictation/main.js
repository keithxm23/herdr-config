import { View, div, svg } from "gpui-kit";
import { checking, nextCommand, run, openOverlay, theme } from "herdr";

// Dock-style magnification: the button grows as the pointer approaches it.
// The layout slot is fixed, so the growth stays inside it.
const RADIUS = 110;     // px from the button centre where the effect starts
const ICON_MIN = 13;    // resting icon size (unchanged look)
const ICON_MAX = 25;
const PUCK_MAX = 28;    // round highlight behind the icon at full magnification
const STEPS = 20;       // quantise so we only re-render on visible changes

export default class VoiceDictation extends View {
  mag = 0; // 0 = resting, 1 = pointer on the button
  box = { width: 28, height: 28 };

  init(_props, cx) {
    if (checking()) return;
    cx.spawn(async () => {
      for (;;) {
        const command = await nextCommand();
        if (command === "closed") this.open = false;
        if (command === "toggle") this.toggle();
      }
    });
  }

  toggle() {
    // Reopening a keyed window replaces it and loses any edits.
    if (this.open) return run("prompt-composer.toggle");
    openOverlay({
      mod: "prompt-composer", kind: "window", key: "voice-dictation",
      width: 420, height: 310, props: { compact: true, autoRecord: true }
    });
    this.open = true;
  }

  // Rear thumb button ("back") toggles dictation anywhere in the window;
  // front thumb button ("forward") stays unmapped for future use.
  mouseDictate(e, cx) {
    const m = e.modifiers;
    if (m?.alt || m?.control || m?.shift || m?.platform || m?.function) return;
    if (e.button !== "back") return;
    cx.stop_propagation();
    this.toggle();
  }

  track(e, cx) {
    const b = e.bounds;
    this.box = { width: b.width, height: b.height };
    const dx = e.local_position.x - b.width / 2;
    const dy = e.local_position.y - b.height / 2;
    const d = Math.hypot(dx, dy);
    const inner = Math.min(b.width, b.height) / 2;
    const k = Math.max(0, Math.min(1, 1 - (d - inner) / (RADIUS - inner)));
    const eased = k * k * (3 - 2 * k); // smoothstep, like the macOS Dock falloff
    const mag = Math.round(eased * STEPS) / STEPS;
    if (mag !== this.mag) {
      this.mag = mag;
      cx.notify();
    }
  }

  render() {
    const t = theme();
    const m = this.mag;
    const icon = ICON_MIN + (ICON_MAX - ICON_MIN) * m;
    const puck = PUCK_MAX * m;
    const sideButton = (e, cx) => this.mouseDictate(e, cx);
    return div().id("voice-dictation-button").size_full().relative()
      .flex().items_center().justify_center()
      .bg(t.chrome).text_color(t.accent)
      .cursor_pointer()
      .tooltip("Dictate a prompt (⌘⇧R or mouse back)")
      .on_mouse_down_out(sideButton)
      .on_mouse_down("back", sideButton)
      .on_click(() => this.toggle())
      .child(div().w(28).h(28).relative().flex().items_center().justify_center()
        .on_window_mouse_move((e, cx) => this.track(e, cx))
        .when(m > 0, (el) => el.child(
          div().absolute().left((28 - puck) / 2).top((28 - puck) / 2)
            .size(puck).rounded_full().bg(t.hover).opacity(Math.min(1, 0.35 + m))
        ))
        .child(svg("mods/voice-dictation/mic.svg").size(icon)))
      .child(div().text_size(11).text_color(t.muted).child("⌘⇧R"));
  }
}
