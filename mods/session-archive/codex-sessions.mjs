import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

const [scope, value] = process.argv.slice(2);
const count = scope === "restore" ? 1 : value;
const limit = Math.max(1, Math.min(500, Number(count) || 100));
const server = spawn("codex", ["app-server"], { stdio: ["pipe", "pipe", "ignore"] });
const lines = createInterface({ input: server.stdout });
let nextId = 0;
let failure;
const pending = new Map();

function fail(error) {
  failure ??= error;
  for (const request of pending.values()) request.reject(error);
  pending.clear();
}

server.on("error", fail);
server.stdin.on("error", fail);
server.on("close", code => fail(new Error(`Codex app-server exited (${code})`)));
lines.on("line", line => {
  let message;
  try { message = JSON.parse(line); } catch { return; }
  const request = pending.get(message.id);
  if (!request) return;
  pending.delete(message.id);
  if (message.error) request.reject(new Error(message.error.message));
  else request.resolve(message.result);
});

function send(message) {
  server.stdin.write(`${JSON.stringify(message)}\n`);
}

function request(method, params) {
  if (failure) return Promise.reject(failure);
  const id = ++nextId;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    send({ id, method, params });
  });
}

async function list(archived) {
  const sessions = [];
  let cursor = null;
  do {
    const page = await request("thread/list", {
      archived, cursor, limit: Math.min(100, limit - sessions.length), sortKey: "updated_at", modelProviders: [],
    });
    for (const thread of page.data) {
      sessions.push({
        source: "codex",
        archived,
        resumeId: thread.id,
        name: thread.name || thread.preview || "Codex session",
        cwd: thread.cwd,
        repository: thread.gitInfo?.originUrl,
        branch: thread.gitInfo?.branch,
        createdAt: new Date(thread.createdAt * 1000).toISOString(),
        modifiedAt: new Date(thread.updatedAt * 1000).toISOString(),
      });
    }
    cursor = page.nextCursor;
  } while (cursor && sessions.length < limit);
  return sessions;
}

const timeout = setTimeout(() => fail(new Error("Codex app-server did not respond")), 20_000);
try {
  await request("initialize", { clientInfo: { name: "herdr-session-archive", version: "1.0.0" } });
  send({ method: "initialized" });
  if (scope === "restore") {
    try {
      await request("thread/unarchive", { threadId: value });
    } catch (error) {
      const { data } = await request("thread/list", {
        includedThreadIds: [value], archived: false, modelProviders: [],
      });
      if (!data.some(thread => thread.id === value)) throw error;
    }
  } else {
    const lists = await Promise.all(scope === "archived" ? [list(true)] : [list(false), list(true)]);
    console.log(JSON.stringify(lists.flat()));
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
} finally {
  clearTimeout(timeout);
  lines.close();
  server.stdin.end();
  server.kill();
}
