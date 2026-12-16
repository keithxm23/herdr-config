import { agents, hc, home, readTextFile, terminalRows } from "herdr";

const EFFORT = {
  low: "L",
  medium: "M",
  high: "H",
  xhigh: "X",
  max: "MAX",
};

const colors = {
  ansi6: "#22a99a",
  ansi3: "#e3814f",
  ansi4: "#5b8def",
  ansi5: "#8b7cf6",
  ansi2: "#3fae6a",
  ansi1: "#d9649a",
};

function json(value) {
  try { return JSON.parse(value); } catch { return {}; }
}

function visibleText(address) {
  const probe = terminalRows(address, 0, 1);
  if (!probe) return "";
  const count = Math.min(probe.total, 16);
  const page = terminalRows(address, Math.max(0, probe.total - count), count);
  return (page?.rows ?? []).map((row) => row.cells.map((cell) => cell.text).join("")).join("\n");
}

function modelFromScreen(address, app) {
  const text = visibleText(address);
  const id = text.match(/\b(mai-code-\d+(?:-\w+)?|gpt-\d+(?:\.\d+)?-[a-z][\w.-]*|claude-(?:opus|sonnet|haiku)-\d+(?:[.-]\d+)+)\b/i)?.[1];
  if (id) return id.toLowerCase().replaceAll(".", "-");
  const named = text.match(/\b(MAI Code \d+|Copilot Fusion|Claude (?:Opus|Sonnet|Haiku) \d+(?:\.\d+)?|GPT-\d+(?:\.\d+)?(?: [A-Za-z]+)?)\b/i)?.[1];
  if (named) return named.toLowerCase();
  if (app === "copilot") return null;
  return null;
}

function modelFromText(text) {
  const id = text.match(/\b(mai-code-\d+(?:-\w+)?|gpt-\d+(?:\.\d+)?-[a-z][\w.-]*|claude-(?:opus|sonnet|haiku)-\d+(?:[.-]\d+)+)\b/i)?.[1];
  if (id) return id.toLowerCase().replaceAll(".", "-");
  return text.match(/\b(MAI Code \d+|Copilot Fusion|Claude (?:Opus|Sonnet|Haiku) \d+(?:\.\d+)?|GPT-\d+(?:\.\d+)?(?: [A-Za-z]+)?)\b/i)?.[1]?.toLowerCase() ?? null;
}

function modelAlias(model) {
  if (!model) return "?";
  if (/mai code 2|mai-code-2/.test(model)) return "M2";
  if (/copilot fusion/.test(model)) return "CF";
  let m = model.match(/claude-(opus|sonnet|haiku)-(\d+)/);
  if (m) return `C${m[2]}${{ opus: "O", sonnet: "S", haiku: "H" }[m[1]]}`;
  m = model.match(/claude (opus|sonnet|haiku) (\d+)/);
  if (m) return `C${m[2]}${{ opus: "O", sonnet: "S", haiku: "H" }[m[1]]}`;
  m = model.match(/gpt-(\d+)\.?(\d*)/);
  if (m) return `G${m[1]}${m[2] || ""}`;
  return model.length > 7 ? model.slice(0, 7) : model;
}

function effortAlias(value) {
  const key = String(value ?? "").toLowerCase();
  return EFFORT[key] ?? (key ? key.toUpperCase().slice(0, 3) : "—");
}

export class AgentDisplay {
  constructor() {
    this.copilot = {};
    this.claude = {};
    this.models = new Map();
  }

  start(cx) {
    const refresh = async () => {
      const [copilot, claude] = await Promise.all([
        readTextFile(`${home()}/.copilot/settings.json`).catch(() => ""),
        readTextFile(`${home()}/.claude/settings.json`).catch(() => ""),
      ]);
      this.copilot = json(copilot);
      this.claude = json(claude);
      const reads = agents().map(async (agent) => {
        const result = await hc(["read", agent.address, "--lines", "16"]).catch(() => null);
        const model = result?.code === 0 ? modelFromText(String(result.stdout ?? "")) : null;
        if (model) this.models.set(agent.address, model);
      });
      await Promise.all(reads);
      cx.notify();
    };
    cx.spawn(refresh);
    cx.timer.every(10000, () => cx.spawn(refresh));
  }

  meta(a, spaces, colorMap) {
    const app = a.app || a.program?.key || "";
    const isCopilot = app === "copilot" || /copilot/i.test(a.program?.name || "");
    const isClaude = app === "claude-code" || /claude/i.test(a.program?.name || "");
    const settings = isCopilot ? this.copilot : isClaude ? this.claude : {};
    let model = this.models.get(a.address) || modelFromScreen(a.address, app);
    if (!model && settings.model && settings.model !== "auto") model = String(settings.model).toLowerCase();
    const screenEffort = visibleText(a.address).match(/\b(?:effort|reasoning)\s*[:=]?\s*(xhigh|high|medium|low|max)\b/i)?.[1];
    const effort = screenEffort || settings.effortLevel || settings.reasoning_effort || settings.env?.CLAUDE_CODE_EFFORT_LEVEL;
    const index = spaces.findIndex((space) => space.id === a.space);
    const token = colorMap?.[a.space] ?? "ansi6";
    return {
      space: { label: `S${index < 0 ? "?" : index + 1}`, color: colors[token] ?? token, tip: `Space ${index + 1}: ${a.space_name}` },
      model: {
        label: `${modelAlias(model)}·${effortAlias(effort)}`,
        tip: `Model: ${model || "unknown"}\nEffort: ${effort || "not reported"}`,
      },
    };
  }
}
