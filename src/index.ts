import { Hono } from "hono";
import { api } from "./api/app.ts";
import { apiNotFound } from "./api/errors.ts";

const app = new Hono<{ Bindings: Env }>();

app.get("/health", (c) => c.json({ ok: true }));
app.route("/", api);
app.notFound((c) => (/^\/v1(\/|$)/.test(c.req.path) ? apiNotFound(c) : c.text("404 Not Found", 404)));

export default app;
