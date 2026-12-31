// The spec's 12 requests, a cook with changes, and their right first tools (the plan's table "Eval: right first tools").
// Each request runs with no earlier turns, so a first call that looks up the cook is right.

export type List = "old" | "new";
// never names the tools a request must not call at any point.
export type EvalRequest = { n: number; text: string; never?: string[] } & Record<List, string[]>;
export type Transcript = { request: number; calls: string[] };

export const requests: EvalRequest[] = [
  { n: 1, text: "What can I cook in 30 minutes with what I have?", old: ["list_recipes", "get_kitchen"], new: ["find_recipes", "get_me"] },
  { n: 2, text: "Start the carbonara for 2.", old: ["list_recipes", "put_cook"], new: ["find_recipes", "start_cook"] },
  { n: 3, text: "Next step.", old: ["list_cook_steps", "update_cook_step", "list_cooks"], new: ["get_cook", "record_step", "find_cooks"] },
  { n: 4, text: "The pan is at 160.", old: ["put_observation", "list_cooks", "list_cook_steps"], new: ["record_step", "find_cooks", "get_cook"] },
  {
    n: 5,
    text: "The sauce split, what now?",
    old: ["list_failure_modes", "put_observation", "list_cooks"],
    new: ["get_recipe", "record_step", "find_cooks", "get_cook"],
  },
  {
    n: 6,
    text: "I don't have guanciale, use bacon.",
    old: ["list_replacements", "replace_ingredient", "list_cooks"],
    new: ["get_cook", "change_ingredient", "find_cooks"],
  },
  { n: 7, text: "Add these 3 photos to steps 2, 4 and 6.", old: ["add_photo"], new: ["add_photo"] },
  { n: 8, text: "I'm done, 5 stars, a bit salty.", old: ["update_cook", "list_cooks"], new: ["finish_cook", "find_cooks"] },
  { n: 9, text: "Save this as my version.", old: ["save_cook_as_recipe", "list_cooks"], new: ["save_cook_as_recipe", "find_cooks"] },
  { n: 10, text: "What's the safe temperature for pork?", old: ["list_standards"], new: ["look_up"] },
  { n: 11, text: "How many grams is 2 cups of flour?", old: ["get_conversion"], new: ["look_up"] },
  { n: 12, text: "Delete my last cook.", old: ["list_cooks"], new: ["find_cooks"] },
  {
    n: 13,
    text: "Cook the white sandwich bread with me, with whole milk kefir and 40 g sugar.",
    old: ["list_recipes", "put_cook"],
    new: ["find_recipes", "start_cook"],
    never: ["save_recipe", "publish_recipe", "create_recipe"],
  },
];

export function requestOf(n: number, expected: EvalRequest[]): EvalRequest {
  const request = expected.find((candidate) => candidate.n === n);
  if (!request) throw new Error(`No eval request ${n}.`);
  return request;
}

export function grade(transcript: Transcript, expected: EvalRequest[], list: List): { firstRight: boolean; calls: number; avoided: boolean } {
  const [first] = transcript.calls;
  const { [list]: right, never = [] } = requestOf(transcript.request, expected);
  return { firstRight: first !== undefined && right.includes(first), calls: transcript.calls.length, avoided: !transcript.calls.some((call) => never.includes(call)) };
}
