import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

// Exercise the real view methods without opening a microphone or terminal.
const source = readFileSync(new URL("./main.js", import.meta.url), "utf8")
  .replace(/^import .*$/gm, "").replace("export default class", "class");
function recording(final = "last words") {
  const sent = [], stops = [];
  const Composer = runInNewContext(source + "\nPromptComposer", {
    checking: () => true, View: class {}, home: () => "", appHome: () => "",
    readTextFile: async () => final,
    exec: async (cmd, args) => { if (cmd === "touch") stops.push(args); },
  });
  let draft = "prior text";
  const view = Object.assign(new Composer(), {
    phase: "recording", id: "r1", target: "t2", control: "text",
    text: { value: () => draft, set_value: v => { draft = v; }, focus() {} },
    send: () => sent.push(draft), flash() {},
  });
  const cx = { notify() {}, stop_propagation() {}, spawn: f => f(cx) };
  return { view, sent, stops, cx, key: () => view.keyDown({ keystroke: "cmd-shift-enter" }, cx) };
}

test("stop once and send only after finalization", async () => {
  const { view, sent, stops, cx, key } = recording();
  key();
  key();
  assert.equal(stops.length, 1);
  assert.deepEqual(sent, []);
  await view.finish(cx, "r1");
  assert.deepEqual(sent, ["prior text\nlast words"]);
});

for (const scenario of ["empty", "dismissed", "target changed", "stop for review"]) {
  test("no delivery when " + scenario, async () => {
    const { view, sent, cx, key } = recording(scenario === "empty" ? "" : undefined);
    if (scenario === "stop for review") view.toggle(cx);
    else key();
    if (scenario === "dismissed") view.closed = true;
    if (scenario === "target changed") view.target = "t3";
    await view.finish(cx, "r1");
    assert.deepEqual(sent, []);
  });
}
