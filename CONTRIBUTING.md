# Contributing

Thanks for helping. The short version:

1. **Open an issue first.** A bug, a recipe that's wrong, an idea. Say what a person can't do today. We agree on the what before anyone writes code.
2. **Keep the PR small.** One change, with a test that fails without it.
3. **Title the PR as a Conventional Commit**, for example `fix(db): a new recipe counts as one draft`. Types: `feat`, `fix`, `docs`, `test`, `chore`, `ci`, `refactor`, `perf`, `build`, `revert`. CI refuses any other title.
4. **Run `pnpm check` before you push.** It generates, typechecks and runs every test. Setup is in the README, "Run it".

## What ships

PRs are squash-merged, so the PR title is the commit. Only `feat:` and `fix:` make a release and deploy. A change to `supabase/`, `library/` or `src/` is one of those. `docs:`, `test:`, `chore:`, `ci:` and `refactor:` merge without a release.

## Signing

You need no signing key. GitHub signs the squash merge.

## Recipes

A recipe is wrong when the grams, the time or the look of a step is off. Open a recipe issue with the recipe's slug, what is wrong and what you measured or saw. Contributions are licensed as the README says.

## Security

Never in an issue. See [SECURITY.md](SECURITY.md).
