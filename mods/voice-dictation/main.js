import { View, div, svg } from "gpui-kit";
import { openOverlay, theme } from "herdr";

export default class VoiceDictation extends View {
  render() {
    const t = theme();
    return div().id("voice-dictation-button").size_full()
      .flex().items_center().justify_center()
      .bg(t.chrome).text_color(t.accent)
      .cursor_pointer().hover((s) => s.bg(t.hover))
      .tooltip("Dictate a prompt")
      .on_click(() => openOverlay({
        mod: "prompt-composer",
        kind: "window",
        key: "voice-dictation",
        width: 420,
        height: 280,
        props: { compact: true, autoRecord: true }
      }))
      .child(svg("mods/voice-dictation/mic.svg").size(13));
  }
}
