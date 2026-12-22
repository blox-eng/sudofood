// The front page's one script: the dish, the typed hero line and the search box's key hint. Bundled by
// scripts/build-site.ts into assets/home.js.

import { startHero, startMantra } from "./hero.ts";
import { findKey } from "./keys.ts";

const figure = document.querySelector<HTMLElement>(".hero-figure");
if (figure) startHero(figure, document.querySelector<HTMLInputElement>("#find"));
const mantra = document.querySelector<HTMLElement>(".mantra");
if (mantra) startMantra(mantra);
const hint = document.querySelector<HTMLElement>(".find-key");
if (hint) hint.textContent = findKey;
