// The /connect page: the address and Quick start copy buttons, the site's totals, the assistant tabs
// and the assistant line's pause button. Bundled by scripts/build-site.ts into assets/connect.js.

// True when the clipboard took the text; false when it is blocked or missing.
async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

const blockedMessage = "Press Ctrl+C or ⌘C to copy";

// Cleared first, so a screen reader announces a second copy too. A blocked copy's message also shows.
function announce(status: HTMLElement, message: string, blocked: boolean) {
  status.textContent = "";
  status.classList.toggle("sr-only", !blocked);
  setTimeout(() => (status.textContent = message), 100);
}

// A copy button turns green with "✓ copied" for a while, then reads as before. Every click resets it
// first, so a blocked copy right after a success never reads "✓ copied".
function copied(button: HTMLButtonElement, ms: number) {
  const label = button.textContent!;
  let timer = 0;
  const reset = () => {
    clearTimeout(timer);
    button.textContent = label;
    button.classList.remove("copied");
  };
  const done = () => {
    button.textContent = "✓ copied";
    button.classList.add("copied");
    timer = window.setTimeout(reset, ms);
  };
  return { reset, done };
}

function startAddressCopy(box: HTMLElement) {
  const text = box.querySelector<HTMLElement>("[data-copy-text]")!;
  const status = box.querySelector<HTMLElement>("[role=status]")!;
  const button = box.querySelector("button")!;
  const { reset, done } = copied(button, 2500);
  button.addEventListener("click", async () => {
    reset();
    if (await copyText(text.textContent!)) {
      done();
      announce(status, "Copied", false);
    } else {
      getSelection()?.selectAllChildren(text);
      announce(status, blockedMessage, true);
    }
  });
}

// Milliseconds: per typed character, between lines, and the toast's stay.
const TYPE = 8;
const LINE = 120;
const TOAST = 5000;

function startPromptCopy(button: HTMLButtonElement, toast: HTMLElement) {
  const prompt = button.dataset.prompt!;
  const hero = button.parentElement!;
  const box = hero.querySelector<HTMLTextAreaElement>(".prompt-box")!;
  const status = hero.querySelector<HTMLElement>(".prompt-status")!;
  const lines = toast.querySelector<HTMLElement>(".toast-lines")!;
  const reduce = matchMedia("(prefers-reduced-motion: reduce)");
  const { reset, done } = copied(button, TOAST);
  let timers: number[] = [];

  function show(texts: string[]) {
    timers.forEach(clearTimeout);
    timers = [];
    lines.replaceChildren();
    toast.hidden = false;
    timers.push(window.setTimeout(() => (toast.hidden = true), TOAST));
    if (reduce.matches) {
      for (const text of texts) lines.append(line(text));
      return;
    }
    let at = 0;
    for (const text of texts) {
      const node = line("");
      timers.push(window.setTimeout(() => lines.append(node), at));
      for (let i = 1; i <= text.length; i++) timers.push(window.setTimeout(() => (node.textContent = text.slice(0, i)), at + i * TYPE));
      at += text.length * TYPE + LINE;
    }
  }

  function line(text: string) {
    const node = document.createElement("div");
    node.className = "toast-line";
    node.textContent = text;
    return node;
  }

  button.hidden = false;
  button.addEventListener("click", async () => {
    reset();
    if (await copyText(prompt)) {
      box.hidden = true;
      done();
      show(["✓ copied. paste it into your assistant."]);
      announce(status, "Copied. Paste it into your assistant.", false);
    } else {
      show(["clipboard: permission denied", "✗ press Ctrl+C or ⌘C, then paste it into your assistant."]);
      box.value = prompt;
      box.hidden = false;
      box.focus();
      box.select();
      announce(status, blockedMessage, true);
    }
  });
}

type Stats = { chefs: number; recipes: number; cooking: number; done: number };

// Only an answer with all four numbers shows: the block never makes one up.
function readStats(value: unknown): Stats | undefined {
  const s = value as Stats;
  return [s?.chefs, s?.recipes, s?.cooking, s?.done].every(Number.isInteger) ? s : undefined;
}

const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`;

// The site's totals under Quick start, asked for once. A failed answer leaves the block hidden.
async function startStats(block: HTMLElement) {
  let stats: Stats | undefined;
  try {
    const res = await fetch("/stats.json");
    stats = res.ok ? readStats(await res.json()) : undefined;
  } catch {
    return;
  }
  if (!stats) return;
  block.textContent = `${count(stats.chefs, "chef")} · ${count(stats.recipes, "recipe")} · ${stats.cooking} cooking now · ${stats.done} cooked`;
  block.hidden = false;
}

// The WAI-ARIA tabs pattern with automatic activation. In markup the tablist is hidden and every panel
// shows under its own heading; the script shows the tablist, drops the headings and hides all panels
// but the selected one.
function startTabs(list: HTMLElement) {
  const tabs = [...list.querySelectorAll<HTMLButtonElement>("[role=tab]")];
  const panel = (tab: HTMLElement) => document.getElementById(tab.getAttribute("aria-controls")!)!;

  function select(chosen: HTMLButtonElement, focus: boolean) {
    for (const tab of tabs) {
      const on = tab === chosen;
      tab.setAttribute("aria-selected", String(on));
      tab.tabIndex = on ? 0 : -1;
      panel(tab).hidden = !on;
    }
    if (focus) chosen.focus();
  }

  const keys: Record<string, (i: number) => number> = {
    ArrowRight: (i) => (i + 1) % tabs.length,
    ArrowLeft: (i) => (i - 1 + tabs.length) % tabs.length,
    Home: () => 0,
    End: () => tabs.length - 1,
  };
  list.addEventListener("keydown", (event) => {
    const move = keys[event.key];
    const index = tabs.indexOf(event.target as HTMLButtonElement);
    if (!move || index < 0) return;
    event.preventDefault();
    select(tabs[move(index)]!, true);
  });
  for (const tab of tabs) tab.addEventListener("click", () => select(tab, false));
  for (const tab of tabs) panel(tab).querySelector<HTMLElement>(".vendor-title")!.hidden = true;
  list.hidden = false;
  select(tabs.find((tab) => tab.getAttribute("aria-selected") === "true") ?? tabs[0]!, false);
}

function startAssistantLine(line: HTMLElement) {
  const pause = line.querySelector("button")!;
  pause.addEventListener("click", () => {
    const paused = pause.getAttribute("aria-pressed") !== "true";
    pause.setAttribute("aria-pressed", String(paused));
    line.classList.toggle("paused", paused);
  });
}

const copy = document.querySelector<HTMLElement>("[data-copy]");
if (copy) startAddressCopy(copy);
const quickStart = document.querySelector<HTMLButtonElement>(".quick-start");
const toast = document.querySelector<HTMLElement>(".toast");
if (quickStart && toast) startPromptCopy(quickStart, toast);
const stats = document.querySelector<HTMLElement>("section.stats");
if (stats) void startStats(stats);
const tabs = document.querySelector<HTMLElement>("[role=tablist]");
if (tabs) startTabs(tabs);
const line = document.querySelector<HTMLElement>(".assistants");
if (line) startAssistantLine(line);
