// A key of its own for each use, derived from AUTH_SECRET with HKDF-SHA256 and the use's name as info,
// so a key that leaks from one use opens no other.
export async function deriveKey(env: Env, info: string): Promise<Uint8Array> {
  const utf8 = new TextEncoder();
  const secret = await crypto.subtle.importKey("raw", utf8.encode(env.AUTH_SECRET), "HKDF", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt: new Uint8Array(), info: utf8.encode(info) }, secret, 256);
  return new Uint8Array(bits);
}
