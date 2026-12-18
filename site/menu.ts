// The phone menu, the header's <details class="tui-menu">, closes like a menu: on a tap outside it and
// on Escape. An Escape that closes it is marked handled (defaultPrevented), so a page's own Escape key
// leaves it alone. Imported by each page's script; without a script the ☰ still opens and closes it.

const openMenu = () => document.querySelector<HTMLDetailsElement>("details.tui-menu[open]");

document.addEventListener("pointerdown", (event) => {
  const menu = openMenu();
  if (menu && !menu.contains(event.target as Node)) menu.open = false;
});

document.addEventListener("keydown", (event) => {
  const menu = openMenu();
  if (event.key !== "Escape" || !menu) return;
  event.preventDefault();
  const focused = menu.contains(document.activeElement);
  menu.open = false;
  if (focused) menu.querySelector<HTMLElement>("summary")?.focus();
});
