const cleanLine = (line) => line.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
  .replace(/^[\s│┃]+|[\s│┃]+$/g, "");

export function questionState(screen) {
  const lines = screen.split("\n").map(cleanLine);
  const start = lines.findLastIndex((line) => /^Copilot needs (?:information|your input)\b/.test(line)
    || /^[╭┌─━ ]*Question(?:\s*\([^)]*\))?[─━ ╮┐]*$/.test(line));
  if (start < 0) return null;
  const body = lines.slice(start);
  const multiline = body.some((line) => /ctrl\+s.*(?:submit|fallback)/i.test(line));
  const custom = body.find((line) => /^(?:[❯›]\s*)?(?:\d+\.\s*)?(?:Other \(type your answer(?: below)?\)|Type your (?:own )?answer(?: here)?(?:\.{3}|…)?)[ \t]*$/i.test(line));
  const editing = multiline || Boolean(custom && /^[❯›]/.test(custom));
  return {
    custom: Boolean(custom),
    editing,
    multiline,
    heading: body.filter((line) => line && !/^[─━╭╮╰╯┌┐└┘]+$/.test(line))
      .slice(0, 2).join("\n"),
  };
}

async function checked(hc, args) {
  const result = await hc(args);
  if (result.code !== 0) throw new Error((result.stderr || result.stdout || "Terminal command failed").trim());
  return result;
}

async function terminalInfo(hc, terminal) {
  return JSON.parse((await checked(hc, ["get", terminal])).stdout);
}

const isCopilot = (info) => info.status?.app === "copilot" || info.foreground?.name === "copilot";
const isBlocked = (info) => info.status?.state === "blocked";
const isApproval = (info) => ["permission", "auth"].includes(info.status?.kind);

export async function deliverTranscript(hc, terminal, text, pause) {
  const info = await terminalInfo(hc, terminal);
  if (!isBlocked(info)) {
    await checked(hc, ["keys", terminal, "space", "backspace"]);
    return checked(hc, ["send", terminal, "--", text]);
  }
  if (!isCopilot(info) || isApproval(info)) {
    throw new Error("Not sent: the terminal is waiting for approval or another dialog, not a Copilot answer");
  }

  const readQuestion = async () => {
    const current = await terminalInfo(hc, terminal);
    if (!isBlocked(current) || isApproval(current) || current.turn !== info.turn) {
      throw new Error("Not sent: the question changed; review the terminal and try again");
    }
    return questionState((await checked(hc, ["read", terminal])).stdout);
  };
  let state = await readQuestion();
  if (!state || (!state.custom && !state.editing)) {
    throw new Error("Not sent: no supported custom-answer field is visible; select it in Copilot first");
  }
  const heading = state.heading;
  for (let steps = 0; !state.editing && steps < 32; steps++) {
    // Arrow keys select Other without confirming any of the suggested answers.
    await checked(hc, ["keys", terminal, "down"]);
    await pause();
    state = await readQuestion();
    if (!state || state.heading !== heading || (!state.custom && !state.editing)) {
      throw new Error("Not sent: the question changed while selecting its custom answer");
    }
  }
  if (!state.editing) throw new Error("Not sent: could not select the custom-answer field");

  const multiline = state.multiline;
  const result = await checked(hc, ["send", terminal, "--force", "--", text]);
  if (multiline) {
    // Older Question dialogs use Enter for a newline, unlike the newer form editor.
    state = await readQuestion();
    if (!state?.editing || !state.multiline || state.heading !== heading) {
      throw new Error("The answer was inserted, but the dialog changed. Finish submitting it in Copilot");
    }
    try {
      await checked(hc, ["keys", terminal, "ctrl+s"]);
    } catch (error) {
      throw new Error(`The answer was inserted; finish submitting it in Copilot. ${error.message}`);
    }
  }
  return result;
}
