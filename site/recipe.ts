// A recipe page's keys: esc goes back to the list it came from, or to /recipes.
document.addEventListener("keydown", (event) => {
  if (event.key !== "Escape" || event.metaKey || event.ctrlKey || event.altKey) return;
  if ((event.target as Element | null)?.closest?.("input, textarea, select")) return;
  const from = document.referrer ? new URL(document.referrer) : null;
  if (from?.origin === location.origin && from.pathname === "/recipes") history.back();
  else location.assign("/recipes");
});
