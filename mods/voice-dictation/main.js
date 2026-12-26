import { View, div, svg } from "gpui-kit";
import { openOverlay, theme } from "herdr";

// Dock-style magnification: the button grows as the pointer approaches it.
// The layout slot is fixed (28px), so the growth stays inside it.
const RADIUS = 110;     // px from the button centre where the effect starts
const ICON_MIN = 13;    // resting icon size (unchanged look)
const ICON_MAX = 25;
const PUCK_MAX = 28;    // round highlight behind the icon at full magnification
const STEPS = 20;       // quantise so we only re-render on visible changes

export default class VoiceDictation extends View {
  mag = 0; // 0 = resting, 1 = pointer on the button
  box = { width: 28, height: 28 };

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
    return div().id("voice-dictation-button").size_full().relative()
      .flex().items_center().justify_center()
      .bg(t.chrome).text_color(t.accent)
      .cursor_pointer()
      .tooltip("Dictate a prompt")
      .on_window_mouse_move((e, cx) => this.track(e, cx))
      .on_click(() => openOverlay({
        mod: "prompt-composer",
        kind: "window",
        key: "voice-dictation",
        width: 420,
        height: 280,
        props: { compact: true, autoRecord: true }
      }))
      .when(m > 0, (el) => el.child(
        div().absolute()
          .left((this.box.width - puck) / 2).top((this.box.height - puck) / 2)
          .size(puck).rounded_full().bg(t.hover).opacity(Math.min(1, 0.35 + m))
      ))
      .child(svg("mods/voice-dictation/mic.svg").size(icon));
  }
}
