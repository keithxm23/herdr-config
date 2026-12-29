import test from "node:test";
import assert from "node:assert/strict";
import { archiveSession, archiveTargets } from "./tab-archive.mjs";

const agent = (address, app, status, extra = {}) => ({ address, app, status, tab: "tab1", ...extra });

test("only eligible agents in the selected tab get archive actions", () => {
  const all = [
    agent("one", "copilot", "idle", { title: "First" }),
    agent("two", "claude-code", "working"),
    agent("three", "codex", "done", { pane_name: "Review" }),
    agent("remote/four", "codex", "idle"),
    agent("five", "copilot", "idle", { tab: "tab2" }),
  ];
  assert.deepEqual(archiveTargets(all, "tab1"), [
    { address: "one", label: "Archive 1: First" },
    { address: "three", label: "Archive 3: Review" },
  ]);
  assert.equal(archiveTargets(all, "tab1", true)[0].label, "Archive 1");
  assert.equal(archiveTargets(all, "tab2")[0].label, "Archive session");
});

test("archive rechecks status and sends only to the selected idle session", async () => {
  const calls = [], notices = [];
  let all = [agent("one", "copilot", "idle", { pane: "p1" })], checks = 0;
  const deps = {
    agents: () => all,
    hc: async args => {
      calls.push(args);
      if (args[0] === "get") return { code: 0, stdout: JSON.stringify(++checks === 1
        ? { status: { app: "copilot", state: "done" }, foreground: { pid: 10 } }
        : { status: null, foreground: { pid: 11 } }) };
      return { code: 0 };
    },
    panes: () => [{ pane: "p1", tab: "tab1", terminal: "one", program: { shell: true } }],
    wait: async () => {},
    run: (...args) => calls.push(args),
    notify: notice => notices.push(notice),
  };
  await archiveSession("one", "tab1", deps);
  assert.deepEqual(calls, [
    ["get", "one", "--json"],
    ["send", "one", "--", "/exit"],
    ["get", "one", "--json"],
    ["pane.close", { pane: "p1" }],
  ]);
  assert.equal(notices.at(-1).title, "Session archived");
  all = [agent("one", "copilot", "working")];
  await archiveSession("one", "tab1", deps);
  assert.equal(calls.length, 4);
  assert.equal(notices.at(-1).title, "Archive unavailable");
});

test("Codex opens its confirmation and reports failed commands", async () => {
  const calls = [], notices = [];
  const deps = {
    agents: () => [agent("two", "codex", "done")],
    run: (...args) => calls.push(args),
    hc: async args => {
      calls.push(args);
      return args[0] === "get"
        ? { code: 0, stdout: JSON.stringify({ status: { app: "codex", state: "idle" } }) }
        : { code: 1, stderr: "not idle" };
    },
    notify: notice => notices.push(notice),
  };
  await archiveSession("two", "tab1", deps);
  assert.deepEqual(calls, [
    ["get", "two", "--json"],
    ["layout.select", { stack: "main", child: "transcript" }],
    ["pane.focus", { terminal: "two" }],
    ["send", "--if", "idle", "two", "--", "/archive"],
  ]);
  assert.equal(notices[0].body, "not idle");
});

test("never closes a pane when the agent has not exited", async () => {
  const calls = [], notices = [];
  const deps = {
    agents: () => [agent("one", "claude-code", "idle", { pane: "p1" })],
    hc: async args => args[0] === "get"
      ? { code: 0, stdout: JSON.stringify({ status: { app: "claude-code", state: "idle" }, foreground: { pid: 10 } }) }
      : { code: 0 },
    panes: () => [],
    wait: async () => {},
    run: (...args) => calls.push(args),
    notify: notice => notices.push(notice),
  };
  await archiveSession("one", "tab1", deps);
  assert.deepEqual(calls, []);
  assert.equal(notices[0].title, "Archive requested");
});

test("refuses to send if the core reports the agent is working", async () => {
  const calls = [], notices = [];
  await archiveSession("one", "tab1", {
    agents: () => [agent("one", "copilot", "idle")],
    hc: async args => {
      calls.push(args);
      return { code: 0, stdout: JSON.stringify({ status: { app: "copilot", state: "working" } }) };
    },
    notify: notice => notices.push(notice),
  });
  assert.deepEqual(calls, [["get", "one", "--json"]]);
  assert.equal(notices[0].title, "Archive failed");
});
