import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

const source = readFileSync(new URL("./main.js", import.meta.url), "utf8")
  .replace(/^import .*$/gm, "")
  .replace("export default class", "class");

function makeEl(handlers) {
  const proxy = new Proxy({}, {
    get(_target, prop) {
      if (prop === "on_mouse_down_out") {
        return (fn) => { handlers.downOut.push(fn); return proxy; };
      }
      if (prop === "on_mouse_down") {
        return (button, fn) => { handlers.down.push([button, fn]); return proxy; };
      }
      return () => proxy;
    },
  });
  return proxy;
}

function setup() {
  const opened = [];
  const ran = [];
  const handlers = { downOut: [], down: [] };
  const VoiceDictation = runInNewContext(source + "\nVoiceDictation", {
    View: class {},
    checking: () => true,
    nextCommand: async () => "",
    run: (cmd, args) => ran.push([cmd, args]),
    openOverlay: (spec) => opened.push(spec),
    theme: () => ({ chrome: "#000", accent: "#fff", hover: "#111", muted: "#888" }),
    div: () => makeEl(handlers),
    svg: () => makeEl(handlers),
  });
  const view = new VoiceDictation();
  view.render();
  return { view, opened, ran, handlers };
}

function pressEvent(button, modifiers = {}) {
  return {
    button,
    modifiers: { alt: false, control: false, shift: false, platform: false, function: false, ...modifiers },
  };
}

test("rear mouse side button (back) starts and toggles dictation", () => {
  const { view, opened, ran, handlers } = setup();
  assert.equal(handlers.downOut.length, 1);
  assert.deepEqual(handlers.down.map(([btn]) => btn), ["back"]);

  let stopped = 0;
  const cx = { stop_propagation() { stopped += 1; } };

  handlers.downOut[0](pressEvent("back"), cx);
  assert.equal(stopped, 1);
  assert.equal(opened.length, 1);
  assert.equal(opened[0].mod, "prompt-composer");
  assert.equal(opened[0].props.autoRecord, true);
  assert.equal(view.open, true);

  // Second press while open toggles recording in prompt-composer.
  handlers.down[0][1](pressEvent("back"), cx);
  assert.equal(stopped, 2);
  assert.deepEqual(ran, [["prompt-composer.toggle", undefined]]);
});

test("front mouse side button (forward) is unmapped", () => {
  const { opened, ran, handlers } = setup();
  let stopped = 0;
  const cx = { stop_propagation() { stopped += 1; } };

  handlers.downOut[0](pressEvent("forward"), cx);
  assert.equal(stopped, 0);
  assert.deepEqual(opened, []);
  assert.deepEqual(ran, []);
});

test("modified back button presses are ignored", () => {
  const { opened, ran, handlers } = setup();
  let stopped = 0;
  const cx = { stop_propagation() { stopped += 1; } };

  for (const mod of ["alt", "control", "shift", "platform", "function"]) {
    handlers.downOut[0](pressEvent("back", { [mod]: true }), cx);
  }
  assert.equal(stopped, 0);
  assert.deepEqual(opened, []);
  assert.deepEqual(ran, []);
});
