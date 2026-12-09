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

const hmacKey = (key: ArrayBuffer | Uint8Array) => crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
const hmac = async (key: CryptoKey, text: string) => crypto.subtle.sign("HMAC", key, encoder.encode(text));

// The signing key of one secret, day, region and service, derived once: four HMACs an address would
// otherwise spend again (Workers Free gives a request 10 ms of CPU). One at a time, as a day has one.
let signing: { for: string; key: Promise<CryptoKey> } | undefined;

function signingKey(secret: string, scope: string[]): Promise<CryptoKey> {
  const id = [secret, ...scope].join("\n");
  if (signing?.for !== id) {
    const key = scope.reduce<Promise<CryptoKey>>(
      async (key, part) => hmacKey(await hmac(await key, part)),
      hmacKey(encoder.encode(`AWS4${secret}`)),
    );
    signing = { for: id, key };
    key.catch(() => {
      if (signing?.key === key) signing = undefined;
    });
  }
  return signing.key;
}

// RFC 3986, as SigV4 wants every name and value: only unreserved characters stay as they are.
const encode = (text: string) => encodeURIComponent(text).replace(/[!'()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);

type Signed = { url: string; expires_at: string };

// An address that lets its holder do one thing to one object until it expires. With contentLength,
// a PUT is signed for a body of that many bytes alone: Storage refuses any other.
export async function signedUrl(
  env: Env,
  method: "GET" | "PUT" | "DELETE",
  key: string,
  seconds: number,
  now = new Date(),
  contentLength?: number,
): Promise<Signed> {
  if (!env.SUPABASE_S3_ACCESS_KEY_ID || !env.SUPABASE_S3_SECRET_ACCESS_KEY) throw new Error("The Storage S3 keys are not set.");
  const endpoint = new URL(`${new URL(env.SUPABASE_URL).origin}/storage/v1/s3`);
  const stamp = now.toISOString().replace(/[-:]|\.\d{3}/g, "");
  const day = stamp.slice(0, 8);
  const scope = `${day}/${env.SUPABASE_S3_REGION}/s3/aws4_request`;
  const path = `${endpoint.pathname}/${bucket}/${key.split("/").map(encode).join("/")}`;
  const headers = contentLength === undefined ? "host" : "content-length;host";
  const query = [
    ["X-Amz-Algorithm", "AWS4-HMAC-SHA256"],
    ["X-Amz-Credential", `${env.SUPABASE_S3_ACCESS_KEY_ID}/${scope}`],
    ["X-Amz-Date", stamp],
    ["X-Amz-Expires", String(seconds)],
    ["X-Amz-SignedHeaders", headers],
  ]
    .map(([name, value]) => `${encode(name!)}=${encode(value!)}`)
    .join("&");
  const canonical = `${contentLength === undefined ? "" : `content-length:${contentLength}\n`}host:${endpoint.host}\n`;
  const request = [method, path, query, canonical, headers, "UNSIGNED-PAYLOAD"].join("\n");
  const toSign = ["AWS4-HMAC-SHA256", stamp, scope, await sha256(request)].join("\n");

  const signer = await signingKey(env.SUPABASE_S3_SECRET_ACCESS_KEY, [day, env.SUPABASE_S3_REGION, "s3", "aws4_request"]);
  const signature = hex(await hmac(signer, toSign));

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
