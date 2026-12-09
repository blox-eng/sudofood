// Supabase Storage through its S3-compatible endpoint: addresses signed in the Worker with AWS
// Signature Version 4 in the query string. A client gets one only to upload; downloads go through the
// Worker (get_attachment_content). Every file lives in one private bucket: uploads/<id> as sent,
// files/<id> once checked and stripped.

const bucket = "attachments";
// A client's upload address lasts 10 minutes.
export const uploadSeconds = 600;

export const uploadKey = (id: string) => `uploads/${id}`;
export const fileKey = (id: string) => `files/${id}`;

const encoder = new TextEncoder();
const hex = (bytes: ArrayBuffer) => [...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
const sha256 = async (text: string) => hex(await crypto.subtle.digest("SHA-256", encoder.encode(text)));

async function hmac(key: ArrayBuffer | Uint8Array, text: string): Promise<ArrayBuffer> {
  const imported = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return crypto.subtle.sign("HMAC", imported, encoder.encode(text));
}

// RFC 3986, as SigV4 wants every name and value: only unreserved characters stay as they are.
const encode = (text: string) => encodeURIComponent(text).replace(/[!'()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);

type Signed = { url: string; expires_at: string };

// An address that lets its holder do one thing to one object until it expires.
export async function signedUrl(env: Env, method: "GET" | "PUT" | "DELETE", key: string, seconds: number, now = new Date()): Promise<Signed> {
  if (!env.SUPABASE_S3_ACCESS_KEY_ID || !env.SUPABASE_S3_SECRET_ACCESS_KEY) throw new Error("The Storage S3 keys are not set.");
  const endpoint = new URL(`${new URL(env.SUPABASE_URL).origin}/storage/v1/s3`);
  const stamp = now.toISOString().replace(/[-:]|\.\d{3}/g, "");
  const day = stamp.slice(0, 8);
  const scope = `${day}/${env.SUPABASE_S3_REGION}/s3/aws4_request`;
  const path = `${endpoint.pathname}/${bucket}/${key.split("/").map(encode).join("/")}`;
  const query = [
    ["X-Amz-Algorithm", "AWS4-HMAC-SHA256"],
    ["X-Amz-Credential", `${env.SUPABASE_S3_ACCESS_KEY_ID}/${scope}`],
    ["X-Amz-Date", stamp],
    ["X-Amz-Expires", String(seconds)],
    ["X-Amz-SignedHeaders", "host"],
  ]
    .map(([name, value]) => `${encode(name!)}=${encode(value!)}`)
    .join("&");
  const request = [method, path, query, `host:${endpoint.host}\n`, "host", "UNSIGNED-PAYLOAD"].join("\n");
  const toSign = ["AWS4-HMAC-SHA256", stamp, scope, await sha256(request)].join("\n");

  let signingKey: ArrayBuffer | Uint8Array = encoder.encode(`AWS4${env.SUPABASE_S3_SECRET_ACCESS_KEY}`);
  for (const part of [day, env.SUPABASE_S3_REGION, "s3", "aws4_request"]) signingKey = await hmac(signingKey, part);
  const signature = hex(await hmac(signingKey, toSign));

  return {
    url: `${endpoint.origin}${path}?${query}&X-Amz-Signature=${signature}`,
    expires_at: new Date(now.getTime() + seconds * 1000).toISOString(),
  };
}

// The Worker's own requests: a short-lived address it uses at once.
export async function storageFetch(env: Env, method: "GET" | "PUT" | "DELETE", key: string, init: RequestInit = {}): Promise<Response> {
  const { url } = await signedUrl(env, method, key, 60);
  return fetch(url, { ...init, method });
}
