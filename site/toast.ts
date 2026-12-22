// The copy toast of the front page's `>_` buttons. A refused clipboard shows the text, selected, to copy by hand.
// It answers the toast, so a caller can keep what it copied from out from under it.

const STAY = 5000;

let toast: HTMLElement | undefined;
let timer: number | undefined;

function shown(): HTMLElement {
  if (!toast) {
    toast = document.createElement("div");
    toast.className = "toast copy-toast";
    toast.setAttribute("role", "status");
    document.body.append(toast);
  }
  window.clearTimeout(timer);
  toast.hidden = false;
  return toast;
}

const hide = () => toast && (toast.hidden = true);

export async function copyWithToast(text: string): Promise<HTMLElement> {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const box = document.createElement("textarea");
    box.readOnly = true;
    box.rows = 6;
    box.value = text;
    box.setAttribute("aria-label", "The prompt");
    box.addEventListener("keydown", (event) => event.key === "Escape" && hide());
    const close = document.createElement("button");
    close.type = "button";
    close.textContent = "esc";
    close.setAttribute("aria-label", "Close");
    close.addEventListener("click", hide);
    const line = document.createElement("p");
    line.textContent = "Press Ctrl+C or ⌘C, then paste it into your assistant.";
    const panel = shown();
    panel.replaceChildren(line, box, close);
    box.focus();
    box.select();
    return panel;
  }
  const panel = shown();
  panel.textContent = "copied · Paste it into your assistant.";
  timer = window.setTimeout(hide, STAY);
  return panel;
}
