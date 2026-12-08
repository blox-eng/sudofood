export type Config = { publicOrigin: string };

export function readConfig(env: { PUBLIC_ORIGIN?: string }): Config {
  const value = env.PUBLIC_ORIGIN;
  if (!value) throw new Error("PUBLIC_ORIGIN is not set.");

  const url = URL.parse(value);
  const secure = url?.protocol === "https:" || (url?.protocol === "http:" && url.hostname === "localhost");
  if (!url || !secure || url.origin !== value) {
    throw new Error(
      `PUBLIC_ORIGIN must be an https origin, such as https://sudo.food (http only on localhost). Got '${value}'.`,
    );
  }

  return { publicOrigin: url.origin };
}
