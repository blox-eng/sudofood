import type { Version } from "../../src/domain/version.ts";
import calamari from "./takes/calamari.json";
import carbonara from "./takes/carbonara.json";
import doner from "./takes/doner.json";
import porchetta from "./takes/porchetta.json";

// The library's earlier takes on four dishes, before the library took the authentic recipes. A test
// whose subject needs what only a take has (a pink beef target with its note, pancetta, a graded swap,
// a crackle step) cooks the take instead. Each call is a fresh copy, so a test may change it.
const takes = { calamari, carbonara, doner, porchetta };

export const take = (id: keyof typeof takes): Version => structuredClone(takes[id]) as unknown as Version;
