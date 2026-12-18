import test from "node:test";
import assert from "node:assert/strict";
import { deliverTranscript, questionState } from "./delivery.js";

const ok = (stdout = "") => ({ code: 0, stdout, stderr: "" });
const questionInfo = { turn: 8, status: { app: "copilot", state: "blocked", kind: "question" } };
const form = (selected, { count = 3, below = false, message = "Which approach should we use?" } = {}) => [
  "Copilot needs information.",
  message,
  "",
  "Approach:",
  ...Array.from({ length: count }, (_, i) => `${selected === i ? "❯" : " "} Option ${i + 1}`),
  `${selected === count ? "❯" : " "} Other (type your answer${below ? " below" : ""})`,
  "↑/↓ select · enter accept · ctrl+d decline · esc cancel",
  below ? "❯ Type your answer..." : "",
].join("\n");
const classic = (selected, { count = 3, message = "Which approach should we use?" } = {}) => [
  "╭─ Question ───────────────────────────────────────────╮",
  `│ ${message} │`,
  ...Array.from({ length: count }, (_, i) => `│ ${selected === i ? "❯" : " "} ${i + 1}. Option ${i + 1} │`),
  `│ ${selected === count ? "❯" : " "} ${count + 1}. ${selected === count ? "Type your answer..." : "Other (type your answer)"} │`,
  selected === count
    ? "│ enter to add new line · ctrl+enter to submit · ctrl+s to submit (fallback) · esc to cancel │"
    : "│ ↑/↓ to select · enter to confirm · esc to cancel │",
  "╰─────────────────────────────────────────────────────╯",
].join("\n");

function terminal({ render = form, selected = 0, count = 3, info = questionInfo, keyError, changed } = {}) {
  const calls = [];
  let moved = false;
  const hc = async (args) => {
    calls.push(args);
    if (args[0] === "get") return ok(JSON.stringify(moved && changed ? changed : info));
    if (args[0] === "read") return ok(render(selected, { count }));
    if (args[0] === "keys" && args[2] === "down") {
      if (keyError) return { code: 1, stderr: keyError };
      selected = Math.min(count, selected + 1);
      moved = true;
    }
    return ok();
  };
  return { hc, calls, deliver: (text = "Use a different approach") => deliverTranscript(hc, "remote/t7", text, async () => {}) };
}
const writes = (calls) => calls.filter(([command]) => ["keys", "send"].includes(command));

test("selects the custom answer regardless of its position in structured forms", async () => {
  for (const count of [1, 3, 5]) {
    const t = terminal({ count, selected: 1 });
    await t.deliver("- Custom\nmultiline answer");
    assert.deepEqual(writes(t.calls), [
      ...Array.from({ length: count - 1 }, () => ["keys", "remote/t7", "down"]),
      ["send", "remote/t7", "--force", "--", "- Custom\nmultiline answer"],
    ]);
  }
});

test("handles an already selected structured custom field without clearing its draft", async () => {
  const t = terminal({ selected: 3, render: (selected, options) => form(selected, { ...options, below: true }) });
  await t.deliver();
  assert.deepEqual(writes(t.calls), [["send", "remote/t7", "--force", "--", "Use a different approach"]]);
});

test("submits legacy multiline question answers using their Ctrl+S fallback", async () => {
  const t = terminal({ render: classic, selected: 2 });
  await t.deliver();
  assert.deepEqual(writes(t.calls), [
    ["keys", "remote/t7", "down"],
    ["send", "remote/t7", "--force", "--", "Use a different approach"],
    ["keys", "remote/t7", "ctrl+s"],
  ]);
});

test("recognizes an already edited legacy answer without needing its placeholder", async () => {
  const screen = classic(3).replace("Type your answer...", "existing draft");
  assert.equal(questionState(screen).editing, true);
});

test("leaves ordinary main-prompt sends unchanged, including option-like text", async () => {
  const t = terminal({ info: { turn: 8, status: { app: "copilot", state: "done" } } });
  await t.deliver("--my answer");
  assert.deepEqual(writes(t.calls), [
    ["keys", "remote/t7", "space", "backspace"],
    ["send", "remote/t7", "--", "--my answer"],
  ]);
});

test("never types into permission, authentication, unknown, or other agents' dialogs", async () => {
  for (const info of [
    { ...questionInfo, status: { ...questionInfo.status, kind: "permission" } },
    { ...questionInfo, status: { ...questionInfo.status, kind: "auth" } },
    { ...questionInfo, status: { ...questionInfo.status, app: "claude-code" } },
  ]) {
    const t = terminal({ info });
    await assert.rejects(t.deliver(), /approval or another dialog/);
    assert.deepEqual(writes(t.calls), []);
  }
  const t = terminal({ render: () => "Allow command?\n❯ Yes\nNo" });
  await assert.rejects(t.deliver(), /no supported custom-answer/);
  assert.deepEqual(writes(t.calls), []);
});

test("does not mistake the main prompt or quoted transcript for an active question", () => {
  assert.equal(questionState("● Copilot needs your input\nOther (type your answer)\n❯ Main prompt"), null);
  assert.equal(questionState("❯ Type your answer..."), null);
});

test("stops if the question disappears, changes, or becomes a permission dialog", async () => {
  for (const changed of [
    { ...questionInfo, turn: 9 },
    { ...questionInfo, status: { ...questionInfo.status, state: "working" } },
    { ...questionInfo, status: { ...questionInfo.status, kind: "permission" } },
  ]) {
    const t = terminal({ changed });
    await assert.rejects(t.deliver(), /question changed/);
    assert.deepEqual(writes(t.calls), [["keys", "remote/t7", "down"]]);
  }
  let reads = 0;
  const t = terminal({ render: (selected) => form(selected, { message: ++reads === 1 ? "First question" : "Different question" }) });
  await assert.rejects(t.deliver(), /question changed/);
  assert.deepEqual(writes(t.calls), [["keys", "remote/t7", "down"]]);
});

test("stops on navigation errors or an unresponsive selector without sending", async () => {
  const failed = terminal({ keyError: "terminal unavailable" });
  await assert.rejects(failed.deliver(), /terminal unavailable/);
  assert.equal(writes(failed.calls).length, 1);
  const stuck = terminal({ render: () => form(0) });
  await assert.rejects(stuck.deliver(), /could not select/);
  assert.equal(stuck.calls.filter(([command]) => command === "send").length, 0);
});

test("propagates sends that fail so the composer can restore the transcript", async () => {
  const t = terminal({ selected: 3 });
  const hc = (args) => args[0] === "send" ? Promise.resolve({ code: 1, stderr: "disconnected" }) : t.hc(args);
  await assert.rejects(deliverTranscript(hc, "remote/t7", "Keep this text", async () => {}), /disconnected/);
});
