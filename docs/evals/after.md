# Eval: the job tools (after)

Not run yet. The run needs `ANTHROPIC_API_KEY`, which is not set (plan, Second-read answer 17). When the owner exports the key, run both evals, the old list first:

```sh
node scripts/eval-tools.ts old docs/evals/tools-cook-before.json docs/evals/instructions-before.json docs/evals/before.md
node scripts/eval-tools.ts new docs/evals/tools-cook-after.json docs/evals/instructions-after.json docs/evals/after.md
```

That writes this file again with the 12 graded rows. Done when this file has at least as many right first tools as `before.md`, with fewer total calls.

The tool lists it reads were saved on 2026-12-22: the cook's is 33,698 bytes (18 tools), the owner's 40,533 bytes (23 tools). The old cook list was 129,634 bytes (46 tools).
