import units from "../../data/units.json";
import { forDisplay } from "./scale.ts";
import { clip, normalize } from "./text.ts";

export class ConvertError extends Error {}

export type Quantity = { amount: number; unit: string; ingredient?: string };

export type Converted = {
  amount: number;
  unit: "g" | "°C" | "°F";
  ingredient: string | null;
  source: string | null;
  verify: boolean;
};

const unitNames: Record<string, string> = {
  cup: "cup", cups: "cup",
  tbsp: "tbsp", tbs: "tbsp", tablespoon: "tbsp", tablespoons: "tbsp",
  tsp: "tsp", teaspoon: "tsp", teaspoons: "tsp",
  ml: "ml", milliliter: "ml", milliliters: "ml", millilitre: "ml", millilitres: "ml",
  l: "l", liter: "l", liters: "l", litre: "l", litres: "l",
  g: "g", gram: "g", grams: "g",
  kg: "kg", kilogram: "kg", kilograms: "kg",
  oz: "oz", ounce: "oz", ounces: "oz",
  lb: "lb", lbs: "lb", pound: "lb", pounds: "lb",
  f: "f", "°f": "f", fahrenheit: "f",
  c: "c", "°c": "c", celsius: "c",
};

const volumes: Record<string, number> = units.volume_ml;
const weights: Record<string, number> = units.weight_g;
const densities = units.densities.map((density) => ({
  keys: density.names.map(normalize),
  gramsPerMl: density.g_per_ml ?? density.g_per_cup! / units.volume_ml.cup,
  source: density.source.name,
  verify: density.verify,
}));

export function convert({ amount, unit, ingredient }: Quantity): Converted {
  const name = ingredient?.trim().replace(/^of\s+/i, "") || undefined;
  const key = unitNames[unit.trim().toLowerCase().replace(/^degrees?\s+/, "").replace(/^°\s*/, "°")];
  if (key === undefined) {
    throw new ConvertError(`I don't know the unit '${clip(unit.trim())}'. Use cup, tbsp, tsp, ml, l, g, kg, oz, lb, °F or °C.`);
  }

  if (key === "f") return { amount: fahrenheitToCelsius(amount), unit: "°C", ingredient: null, source: null, verify: false };
  if (key === "c") return { amount: Math.round((amount * 9) / 5 + 32), unit: "°F", ingredient: null, source: null, verify: false };
  if (amount <= 0) throw new ConvertError("The amount must be more than 0.");

  const gramsPerUnit = weights[key];
  if (gramsPerUnit !== undefined) {
    const { name: source, verify } = units.units_source;
    return { amount: forDisplay(amount * gramsPerUnit), unit: "g", ingredient: name ?? null, source, verify };
  }

  if (name === undefined) throw new ConvertError("Say what it is, like '2 cups flour', so I can weigh it.");
  const density = densities.find((candidate) => candidate.keys.includes(normalize(name)));
  if (density === undefined) throw new ConvertError(`I don't know the density of '${clip(name)}'. Weigh it, or give grams.`);
  const grams = amount * volumes[key]! * density.gramsPerMl;
  return { amount: forDisplay(grams), unit: "g", ingredient: name, source: density.source, verify: density.verify };
}

// "2 cups flour", "1 1/2 cups of rice", "350 F", "350°F", "-4 degrees F", "180 C", "1 lb".
export function parseQuantity(text: string): Quantity {
  const match = /^\s*(-?(?:\d+\s+\d+\/\d+|\d+\/\d+|\d+(?:\.\d+)?))\s*(°\s*[fc]\b|degrees?\s+\S+|[^\s\d]+)\s*(.*?)\s*$/iu.exec(text);
  const amount = match && readAmount(match[1]!);
  if (!match || amount === null) throw new ConvertError(`I can't read '${clip(text.trim())}'. Write it like '2 cups flour' or '350 F'.`);
  const [, , unit, rest] = match;
  return { amount, unit: unit!, ingredient: rest === "" ? undefined : rest };
}

// "|| 0" turns -0 into 0.
export function fahrenheitToCelsius(fahrenheit: number): number {
  return Math.round(((fahrenheit - 32) * 5) / 9) || 0;
}

function readAmount(text: string): number | null {
  const sign = text.startsWith("-") ? -1 : 1;
  const unsigned = text.replace(/^-/, "");
  const [whole, fraction] = unsigned.includes("/") && !unsigned.includes(" ") ? ["0", unsigned] : unsigned.split(/\s+/);
  let amount = Number(whole);
  if (fraction !== undefined) {
    const [top, bottom] = fraction.split("/").map(Number);
    if (!bottom) return null;
    amount += top! / bottom;
  }
  return sign * amount;
}
