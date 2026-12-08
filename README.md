# sudo.food

Recipes your AI assistant can cook with you. Ask it what to make, cook it step by step, and your cook log lands on sudo.food for everyone.

sudo.food is a REST API under `/v1` and an MCP server under `/mcp`, served by one Cloudflare Worker.

## Develop

Needs Node 24 and pnpm (the version in `package.json`; `corepack enable` picks it).

```sh
pnpm install
pnpm dev     # http://localhost:8787
pnpm check   # generate, typecheck, test
```

## Licences

Code: MIT (`LICENSE`). Recipes: CC BY-SA 4.0 (`recipes/LICENSE`).
