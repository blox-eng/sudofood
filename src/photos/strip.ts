// Removes metadata (EXIF with GPS, XMP, IPTC, comments, text chunks) from JPEG, PNG and WebP bytes
// without decoding the image: the blocks that hold pixels are copied byte for byte. Anything that is
// not exactly one of the three types, judged by its bytes, or whose blocks run past its end, is
// refused (undefined). Bytes after the image's end (an appended zip or web page) are dropped.
// The dimensions are the largest its headers declare, read without decoding, so a caller can refuse
// a decompression bomb before anything decodes it.

export type PhotoType = "image/jpeg" | "image/png" | "image/webp";
export type Photo = { type: PhotoType; bytes: Uint8Array; width: number; height: number };
type Parsed = { bytes: Uint8Array; width: number; height: number };

export const extensions: Record<PhotoType, string> = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" };

export function stripMetadata(data: Uint8Array): Photo | undefined {
  if (data[0] === 0xff && data[1] === 0xd8) return photo("image/jpeg", jpeg(data));
  if (startsWith(data, pngSignature)) return photo("image/png", png(data));
  return photo("image/webp", webp(data));
}

const photo = (type: PhotoType, parsed: Parsed | undefined) => parsed && { type, ...parsed };

const ascii = (text: string) => Uint8Array.from(text, (char) => char.charCodeAt(0));
const startsWith = (data: Uint8Array, prefix: Uint8Array, at = 0) =>
  data.length >= at + prefix.length && prefix.every((byte, i) => data[at + i] === byte);
const u16be = (data: Uint8Array, at: number) => (data[at]! << 8) | data[at + 1]!;
const u32be = (data: Uint8Array, at: number) => ((data[at]! << 24) | (data[at + 1]! << 16) | (data[at + 2]! << 8) | data[at + 3]!) >>> 0;
const u32le = (data: Uint8Array, at: number) => ((data[at + 3]! << 24) | (data[at + 2]! << 16) | (data[at + 1]! << 8) | data[at]!) >>> 0;
const u24le = (data: Uint8Array, at: number) => data[at]! | (data[at + 1]! << 8) | (data[at + 2]! << 16);
const u16le = (data: Uint8Array, at: number) => data[at]! | (data[at + 1]! << 8);

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

// --- JPEG: segments up to each scan, the scan's entropy-coded bytes, until the end marker ---

const SOI = 0xd8;
const EOI = 0xd9;
const SOS = 0xda;
const APP0 = 0xe0;
const APP1 = 0xe1;
const APP2 = 0xe2;
const APP14 = 0xee;
const COM = 0xfe;
const exifHeader = ascii("Exif\0\0");

// Kept: the colour profile (APP2 ICC_PROFILE), Adobe's colour transform (APP14) and every non-APP
// segment (tables, frame, restart interval). Dropped: every other APPn (EXIF, XMP, IPTC, JFXX and
// MPF with their embedded images, maker blocks) and comments. JFIF and EXIF are rewritten below.
function keepSegment(marker: number, body: Uint8Array): boolean {
  if (marker === COM) return false;
  if (marker < APP0 || marker > 0xef) return true;
  if (marker === APP2) return startsWith(body, ascii("ICC_PROFILE\0"));
  return marker === APP14 && startsWith(body, ascii("Adobe"));
}

// JFIF's fixed 16-byte header (version, units, density) with no thumbnail: its optional thumbnail
// and anything after it are dropped.
function jfifSegment(body: Uint8Array): Uint8Array | undefined {
  if (!startsWith(body, ascii("JFIF\0")) || body.length < 14) return undefined;
  return concat([Uint8Array.of(0xff, APP0, 0x00, 16), body.subarray(0, 12), Uint8Array.of(0, 0)]);
}

// Markers this parser takes; the rest are reserved (0x02–0xBF, JPG 0xC8, JPGn 0xF0–0xFD) or invalid here.
const knownMarker = (marker: number) => marker >= 0xc0 && marker !== 0xc8 && !(marker >= 0xf0 && marker <= 0xfd) && marker !== 0xff;

const isFrame = (marker: number) => marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;

function jpeg(data: Uint8Array): Parsed | undefined {
  const out: Uint8Array[] = [data.subarray(0, 2)];
  let at = 2;
  let frame = false;
  let width = 0;
  let height = 0;
  // The minimal EXIF block goes where the first EXIF block was, with the first Orientation found.
  let exifSlot = -1;
  let orientation: number | undefined;
  for (;;) {
    if (at + 2 > data.length || data[at] !== 0xff) return undefined;
    const marker = data[at + 1]!;
    if (marker === 0xff) {
      at += 1; // fill byte
      continue;
    }
    if (marker === EOI) {
      out.push(data.subarray(at, at + 2));
      if (exifSlot >= 0 && orientation !== undefined) out[exifSlot] = orientationSegment(orientation);
      return frame ? { bytes: concat(out), width, height } : undefined;
    }
    if (!knownMarker(marker) || marker === SOI || (marker >= 0xd0 && marker <= 0xd7) || at + 4 > data.length) return undefined;
    const length = u16be(data, at + 2);
    const end = at + 2 + length;
    if (length < 2 || end > data.length) return undefined;
    const body = data.subarray(at + 4, end);

    if (isFrame(marker)) {
      // A height of 0 is set later by a DNL marker: refused, so no frame hides its size.
      if (body.length < 5 || u16be(body, 1) === 0 || u16be(body, 3) === 0) return undefined;
      frame = true;
      height = Math.max(height, u16be(body, 1));
      width = Math.max(width, u16be(body, 3));
    }
    if (marker === APP0) {
      const jfif = jfifSegment(body);
      if (jfif) out.push(jfif);
    } else if (marker === APP1 && startsWith(body, exifHeader)) {
      if (exifSlot < 0) {
        exifSlot = out.length;
        out.push(new Uint8Array());
      }
      orientation ??= exifOrientation(body.subarray(6));
    } else if (keepSegment(marker, body)) {
      out.push(data.subarray(at, end));
    }
    at = end;

    if (marker === SOS) {
      if (!frame) return undefined;
      const scanEnd = endOfScan(data, at);
      if (scanEnd === undefined) return undefined;
      out.push(data.subarray(at, scanEnd));
      at = scanEnd;
    }
  }
}

// Entropy-coded data runs until a marker that is not a stuffed 0x00, a restart marker or a fill byte.
function endOfScan(data: Uint8Array, from: number): number | undefined {
  for (let at = from; at + 1 < data.length; at++) {
    if (data[at] !== 0xff) continue;
    const next = data[at + 1]!;
    if (next === 0x00 || next === 0xff || (next >= 0xd0 && next <= 0xd7)) continue;
    return at;
  }
  return undefined;
}

// The Orientation tag (0x0112, one SHORT of 1 to 8) of IFD0, or undefined when there is none or the
// block is malformed.
function exifOrientation(tiff: Uint8Array): number | undefined {
  if (tiff.length < 8) return undefined;
  const little = tiff[0] === 0x49 && tiff[1] === 0x49;
  if (!little && !(tiff[0] === 0x4d && tiff[1] === 0x4d)) return undefined;
  const u16 = (at: number) => (little ? tiff[at]! | (tiff[at + 1]! << 8) : u16be(tiff, at));
  const u32 = (at: number) => (little ? u32le(tiff, at) : u32be(tiff, at));
  if (u16(2) !== 42) return undefined;
  const ifd = u32(4);
  if (ifd + 2 > tiff.length) return undefined;
  const count = u16(ifd);
  for (let i = 0; i < count; i++) {
    const entry = ifd + 2 + i * 12;
    if (entry + 12 > tiff.length) return undefined;
    if (u16(entry) !== 0x0112) continue;
    const value = u16(entry + 8);
    return u16(entry + 2) === 3 && u32(entry + 4) === 1 && value >= 1 && value <= 8 ? value : undefined;
  }
  return undefined;
}

// A big-endian EXIF block with one IFD holding only Orientation.
function orientationSegment(orientation: number): Uint8Array {
  // prettier-ignore
  return Uint8Array.of(
    0xff, APP1, 0x00, 34,
    ...exifHeader,
    0x4d, 0x4d, 0x00, 0x2a, 0x00, 0x00, 0x00, 0x08,
    0x00, 0x01,
    0x01, 0x12, 0x00, 0x03, 0x00, 0x00, 0x00, 0x01, 0x00, orientation, 0x00, 0x00,
    0x00, 0x00, 0x00, 0x00,
  );
}

// --- PNG: the signature, then chunks from IHDR to IEND; only chunks that draw the image are kept ---

const pngSignature = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a);
const pngKept = new Set([
  "IHDR", "PLTE", "IDAT", "IEND", "tRNS", "gAMA", "cHRM", "sRGB", "iCCP", "sBIT", "bKGD", "pHYs", "cICP", "mDCV", "cLLI",
  "acTL", "fcTL", "fdAT",
]);

function png(data: Uint8Array): Parsed | undefined {
  const out: Uint8Array[] = [pngSignature];
  let at = 8;
  let first = true;
  for (;;) {
    if (at + 12 > data.length) return undefined;
    const length = u32be(data, at);
    const end = at + 12 + length;
    if (length > 0x7fffffff || end > data.length) return undefined;
    const type = String.fromCharCode(...data.subarray(at + 4, at + 8));
    if (!/^[A-Za-z]{4}$/.test(type) || first !== (type === "IHDR")) return undefined;
    if (first && length < 13) return undefined;
    first = false;
    if (pngKept.has(type)) out.push(data.subarray(at, end));
    if (type === "IEND") return { bytes: concat(out), width: u32be(data, 16), height: u32be(data, 20) };
    at = end;
  }
}

// --- WebP: a RIFF of chunks; only the image's own chunks are kept, and VP8X loses its metadata flags ---

const webpKept = new Set(["VP8X", "VP8 ", "VP8L", "ALPH", "ANIM", "ANMF", "ICCP"]);
const webpImages = new Set(["VP8 ", "VP8L", "ANMF"]);
const EXIF_FLAG = 0x08;
const XMP_FLAG = 0x04;

// The canvas of VP8X, each frame of an animation (ANMF) and each still bitstream (VP8, VP8L).
function webpSize(fourcc: string, data: Uint8Array, at: number, size: number): [number, number] | undefined {
  const body = at + 8;
  if (fourcc === "VP8X") return [1 + u24le(data, body + 4), 1 + u24le(data, body + 7)];
  if (fourcc === "ANMF") return size < 12 ? undefined : [1 + u24le(data, body + 6), 1 + u24le(data, body + 9)];
  if (fourcc === "VP8L") {
    if (size < 5 || data[body] !== 0x2f) return undefined;
    const bits = u32le(data, body + 1);
    return [1 + (bits & 0x3fff), 1 + ((bits >>> 14) & 0x3fff)];
  }
  if (fourcc === "VP8 ") return size < 10 ? undefined : [u16le(data, body + 6) & 0x3fff, u16le(data, body + 8) & 0x3fff];
  return [0, 0];
}

function webp(data: Uint8Array): Parsed | undefined {
  if (!startsWith(data, ascii("RIFF")) || !startsWith(data, ascii("WEBP"), 8)) return undefined;
  const riffEnd = 8 + u32le(data, 4);
  if (riffEnd > data.length || riffEnd < 12) return undefined;
  const chunks: Uint8Array[] = [];
  let image = false;
  let width = 0;
  let height = 0;
  let at = 12;
  while (at < riffEnd) {
    if (at + 8 > riffEnd) return undefined;
    const fourcc = String.fromCharCode(...data.subarray(at, at + 4));
    const size = u32le(data, at + 4);
    const end = at + 8 + size + (size % 2);
    if (end > riffEnd) return undefined;
    if (webpImages.has(fourcc)) image = true;
    if (fourcc === "VP8X" && (at !== 12 || size < 10)) return undefined;
    const dimensions = webpSize(fourcc, data, at, size);
    if (dimensions === undefined) return undefined;
    width = Math.max(width, dimensions[0]);
    height = Math.max(height, dimensions[1]);
    if (fourcc === "VP8X") {
      const chunk = data.slice(at, end);
      chunk[8] = chunk[8]! & ~(EXIF_FLAG | XMP_FLAG);
      chunks.push(chunk);
    } else if (webpKept.has(fourcc)) {
      chunks.push(data.subarray(at, end));
    }
    at = end;
  }
  if (!image) return undefined;
  const body = concat(chunks);
  const size = 4 + body.length;
  const bytes = concat([ascii("RIFF"), Uint8Array.of(size & 0xff, (size >> 8) & 0xff, (size >> 16) & 0xff, size >>> 24), ascii("WEBP"), body]);
  return { bytes, width, height };
}
