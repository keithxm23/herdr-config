// Keep this file in sync with the other switcher mod. Herdr imports within each mod folder.
import { appHome, exec } from "herdr";

const CODEX_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const sessionId = value => typeof value === "string" && CODEX_ID.test(value) ? value.toLowerCase() : null;

export const isCodex = agent => /codex/i.test(agent?.app || agent?.program?.key || agent?.program?.name || "");
export const USAGE_TIP = "Tokens recorded in this Codex thread. Dollar amounts are estimates at API rates.";

function target(terminal) {
  if (!terminal || terminal.state !== "live" || terminal.address.includes("/")) return null;
  const { pid, argv, name } = terminal.foreground ?? {};
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  try {
    const label = JSON.parse(terminal.labels?.["powertools.tasks"] ?? "null");
    const session = sessionId(label?.session);
    if (label?.kind === "codex" && label.pid === pid && session) {
      return { pid, session, transcript: label.transcript };
    }
  } catch { /* A missing or obsolete label can be resolved by the live process. */ }
  const args = argv ?? [];
  const resume = args.findIndex(arg => arg === "resume" || arg === "--resume");
  const session = resume < 0 ? null : sessionId(args[resume + 1]);
  const launcher = /^node(?:\.exe)?$/i.test(name?.split(/[\\/]/).pop() ?? "")
    && /(?:^|[\\/])codex\.js$/i.test(args[1] ?? "");
  return { pid, resume: session, launcher };
}

export class CodexUsage {
  values = new Map();

  async refresh(agents, terminals) {
    if (this.reading) return;
    const byAddress = new Map(terminals.map(t => [t.address, t]));
    const requests = agents.filter(isCodex).map(a => [a.address, target(byAddress.get(a.address))])
      .filter(([, request]) => request);
    if (!requests.length) {
      this.values.clear();
      return;
    }
    this.reading = true;
    try {
      const result = await exec("node", [`${appHome()}/mods/agent-usage/collect.mjs`,
        "--live-codex-usage", JSON.stringify(requests.map(([, request]) => request))], { timeout: 8000 });
      if (result.code !== 0) return;
      const results = JSON.parse(result.stdout);
      this.values = new Map(requests.map(([address, request], index) =>
        [address, { key: JSON.stringify(request), usage: results[index] }]));
    } catch { /* Local usage is optional when Node or a transcript is unavailable. */ }
    finally { this.reading = false; }
  }

  label(terminal) {
    const value = this.values.get(terminal?.address);
    if (!value?.usage || value.key !== JSON.stringify(target(terminal))) return null;
    const { tokens, cost } = value.usage;
    const count = tokens >= 1e9 ? `${+(tokens / 1e9).toFixed(1)}B`
      : tokens >= 1e6 ? `${+(tokens / 1e6).toFixed(1)}M`
      : tokens >= 1e3 ? `${+(tokens / 1e3).toFixed(1)}K` : String(tokens);
    const price = cost > 0 && cost < 0.01 ? "<$0.01 est." : `$${cost?.toFixed(2)} est.`;
    return cost === null ? `${count} tokens` : `${count} tokens · ${price}`;
  }
}
