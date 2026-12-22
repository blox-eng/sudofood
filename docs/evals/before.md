# Eval: the old tool list (before)

Not run yet. The run needs `ANTHROPIC_API_KEY`, which is not set (plan, Second-read answer 17). When the owner exports the key, run:

```sh
node scripts/eval-tools.ts old docs/evals/tools-cook-before.json docs/evals/instructions-before.json docs/evals/before.md
```

That writes this file again with the 12 graded rows. The tool lists it reads were saved on 2026-12-21; their sizes are in the plan's "Baseline".
