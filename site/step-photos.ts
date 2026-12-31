// "+ photo" under each step of the reader's own recipe. The page is one copy for everyone, so this asks
// sudo.food whose recipe it is, and adds nothing for anyone but its author. Turnstile loads on the first
// tap, and shows something only when Cloudflare needs a person.
import { maxPhotoBytes, maxPhotos, maxSend, photoTooBig, photoTypes, tooManySent, tooMuchSent } from "../src/photos/send.ts";

type Turnstile = { render(box: HTMLElement, options: object): string; remove(widget: string): void };

const lost = "The photo did not arrive. Check your connection, then tap + photo again.";
const failed = "sudo.food could not add the photo. Try again in a few minutes.";
const notAPerson = "sudo.food could not check that you are a person. Tap + photo to try again.";

const list = document.querySelector<HTMLElement>(".steps[data-sitekey]");
const slug = location.pathname.split("/")[2];
const address = `/photos/recipe/${slug}`;

// A failure in the words the step shows.
class Said extends Error {}

let loading: Promise<Turnstile> | undefined;

function turnstile(): Promise<Turnstile> {
  loading ??= new Promise<Turnstile>((resolve, reject) => {
    const script = document.createElement("script");
    script.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
    script.addEventListener("load", () => resolve((window as unknown as { turnstile: Turnstile }).turnstile));
    script.addEventListener("error", () => {
      script.remove();
      loading = undefined;
      reject(new Said(lost));
    });
    document.head.append(script);
  });
  return loading;
}

// Turnstile says nothing when its own page cannot load. A person who is asked something has all the time they need.
const silentMs = 30_000;

// A token passes once, so each send has a widget of its own, under its step.
async function personToken(box: HTMLElement): Promise<string> {
  // Offline, the script may still come from the browser's cache, and then wait.
  if (!navigator.onLine) throw new Said(lost);
  const widgets = await turnstile();
  let widget: string | undefined;
  let silence: number | undefined;
  try {
    return await new Promise<string>((resolve, reject) => {
      silence = window.setTimeout(() => reject(new Said(lost)), silentMs);
      widget = widgets.render(box, {
        sitekey: list!.dataset.sitekey,
        action: "photo",
        appearance: "interaction-only",
        // The flexible widget is at least 300 px wide.
        size: box.clientWidth < 300 ? "compact" : "flexible",
        callback: resolve,
        "before-interactive-callback": () => window.clearTimeout(silence),
        "error-callback": () => reject(new Said(notAPerson)),
      });
    });
  } finally {
    window.clearTimeout(silence);
    if (widget !== undefined) widgets.remove(widget);
  }
}

function refusal(files: File[]): string | undefined {
  if (files.length > maxPhotos) return tooManySent;
  if (files.some((file) => file.size > maxPhotoBytes)) return photoTooBig;
  // The form around the photos takes some of the send too.
  if (files.reduce((sum, file) => sum + file.size, 0) > maxSend - 65_536) return tooMuchSent;
}

async function send(step: number, label: string, files: File[], box: HTMLElement): Promise<string[]> {
  const form = new FormData();
  form.set("step", String(step));
  form.set("label", label);
  for (const file of files) form.append("photos", file);
  form.set("cf-turnstile-response", await personToken(box));
  const res = await fetch(address, { method: "POST", body: form }).catch(() => {
    throw new Said(lost);
  });
  const answer = (await res.json().catch(() => ({}))) as { photos?: string[]; message?: string };
  if (!res.ok || !answer.photos) throw new Said(answer.message ?? failed);
  return answer.photos;
}

// Each send makes a new version of the recipe, so one waits for the one before it.
let before: Promise<unknown> = Promise.resolve();

function addButton(item: HTMLElement, step: number) {
  const label = item.querySelector("h3")?.textContent?.slice(`${step} `.length) ?? "";
  const input = document.createElement("input");
  input.type = "file";
  input.multiple = true;
  input.accept = photoTypes.join(",");
  input.hidden = true;
  const button = document.createElement("button");
  button.type = "button";
  button.className = "add-photo";
  const box = document.createElement("div");
  const said = document.createElement("p");
  said.className = "said";
  said.setAttribute("role", "status");

  const show = (text: string) => {
    button.textContent = text;
    button.setAttribute("aria-label", `${text}, step ${step}`);
    button.disabled = text !== "+ photo";
  };
  show("+ photo");

  button.addEventListener("click", () => {
    input.click();
    // Ready by the time a photo is chosen; a failure is said when it is sent.
    turnstile().catch(() => undefined);
  });
  input.addEventListener("change", async () => {
    const files = [...(input.files ?? [])];
    input.value = "";
    if (files.length === 0) return;
    said.textContent = refusal(files) ?? "";
    if (said.textContent) return;
    show("sending…");
    const sent = before.then(() => send(step, label, files, box));
    before = sent.catch(() => undefined);
    try {
      for (const url of await sent) {
        const photo = document.createElement("img");
        photo.src = url;
        photo.alt = `${document.querySelector("h1")?.textContent}, ${label}`;
        button.before(photo);
      }
    } catch (err) {
      if (!(err instanceof Said)) console.error(err);
      said.textContent = err instanceof Said ? err.message : failed;
    }
    show("+ photo");
    // A disabled button drops the keyboard's place on the page.
    if (document.activeElement === document.body) button.focus({ preventScroll: true });
  });
  item.append(button, input, box, said);
}

async function start() {
  if (!list) return;
  const res = await fetch(address).catch(() => undefined);
  if (!res?.ok || !((await res.json()) as { mine: boolean }).mine) return;
  [...list.children].forEach((item, i) => addButton(item as HTMLElement, i + 1));
}

void start();
