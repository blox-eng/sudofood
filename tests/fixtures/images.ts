// Tiny test images (2×2 px), and the same images with metadata blocks put in. Every location in
// them is fake: the GPS block names no real place.
const bytes = (base64: string) => Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
const ascii = (text: string) => new TextEncoder().encode(text);
export const concat = (...parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
};
const u16be = (n: number) => Uint8Array.of(n >> 8, n & 0xff);
const u32be = (n: number) => Uint8Array.of(n >>> 24, (n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff);
const u32le = (n: number) => Uint8Array.of(n & 0xff, (n >> 8) & 0xff, (n >> 16) & 0xff, n >>> 24);

export const fakeGps = "FAKE-GPS 00.0000N 00.0000E";

// Baseline JPEG: SOI, APP0 (JFIF, 18 bytes), then the tables, the frame and the scan.
export const jpeg = bytes(
  "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAYEBQYFBAYGBQYHBwYIChAKCgkJChQODwwQFxQYGBcUFhYaHSUfGhsjHBYWICwgIyYnKSopGR8tMC0oMCUoKSj/2wBDAQcHBwoIChMKChMoGhYaKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCj/wAARCAACAAIDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwCzRRRXwR9sf//Z",
);
// Progressive JPEG: several scans, with tables between them.
export const progressiveJpeg = bytes(
  "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAYEBQYFBAYGBQYHBwYIChAKCgkJChQODwwQFxQYGBcUFhYaHSUfGhsjHBYWICwgIyYnKSopGR8tMC0oMCUoKSj/2wBDAQcHBwoIChMKChMoGhYaKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCj/wgARCAACAAIDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAP/xAAUAQEAAAAAAAAAAAAAAAAAAAAF/9oADAMBAAIQAxAAAAGgAb//xAAUEAEAAAAAAAAAAAAAAAAAAAAA/9oACAEBAAEFAn//xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oACAEDAQE/AX//xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oACAECAQE/AX//xAAUEAEAAAAAAAAAAAAAAAAAAAAA/9oACAEBAAY/An//xAAUEAEAAAAAAAAAAAAAAAAAAAAA/9oACAEBAAE/IX//2gAMAwEAAgADAAAAEPv/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oACAEDAQE/EH//xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oACAECAQE/EH//xAAUEAEAAAAAAAAAAAAAAAAAAAAA/9oACAEBAAE/EH//2Q==",
);
export const png = bytes("iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGM8UaHBwMDAxMDAwMDAAAARqgFsecZ2JgAAAABJRU5ErkJggg==");
// A lossless WebP: RIFF header, then one VP8L chunk.
export const webp = bytes("UklGRh4AAABXRUJQVlA4TBEAAAAvAUAAAAdQvCIXpf+BiOh/AAA=");

export const jpegSegment = (marker: number, body: Uint8Array) => concat(Uint8Array.of(0xff, marker), u16be(body.length + 2), body);

// An EXIF block, big-endian, with IFD0 { Orientation, GPS pointer } and a GPS IFD holding the fake place.
export function exifWithGps(orientation?: number): Uint8Array {
  const gpsText = concat(ascii("ASCII\0\0\0"), ascii(fakeGps));
  const entry = (tag: number, type: number, count: number, value: Uint8Array) => concat(u16be(tag), u16be(type), u32be(count), value);
  const ifd0Entries = [
    ...(orientation === undefined ? [] : [entry(0x0112, 3, 1, concat(u16be(orientation), u16be(0)))]),
    entry(0x8825, 4, 1, u32be(0)), // patched below
  ];
  const ifd0Size = 2 + ifd0Entries.length * 12 + 4;
  const gpsIfdAt = 8 + ifd0Size;
  ifd0Entries[ifd0Entries.length - 1] = entry(0x8825, 4, 1, u32be(gpsIfdAt));
  const gpsIfdSize = 2 + 12 + 4;
  const gpsIfd = concat(u16be(1), entry(0x001c, 7, gpsText.length, u32be(gpsIfdAt + gpsIfdSize)), u32be(0));
  const tiff = concat(ascii("MM\0*"), u32be(8), u16be(ifd0Entries.length), ...ifd0Entries, u32be(0), gpsIfd, gpsText);
  return jpegSegment(0xe1, concat(ascii("Exif\0\0"), tiff));
}

// What the stripper writes instead: an EXIF block with only the Orientation tag.
export const orientationOnly = (orientation: number) =>
  jpegSegment(0xe1, concat(ascii("Exif\0\0MM\0*"), u32be(8), u16be(1), u16be(0x0112), u16be(3), u32be(1), u16be(orientation), u16be(0), u32be(0)));

export const xmpSegment = jpegSegment(
  0xe1,
  concat(ascii("http://ns.adobe.com/xap/1.0/\0"), ascii(`<x:xmpmeta><rdf:Description exif:GPSLatitude="${fakeGps}"/></x:xmpmeta>`)),
);
export const iptcSegment = jpegSegment(0xed, concat(ascii("Photoshop 3.0\x008BIM"), ascii(`City ${fakeGps}`)));
export const commentSegment = jpegSegment(0xfe, ascii(`shot at ${fakeGps}`));

// Inserts blocks into a JPEG right after its APP0, where cameras put theirs.
export const intoJpeg = (base: Uint8Array, ...blocks: Uint8Array[]) => concat(base.subarray(0, 20), ...blocks, base.subarray(20));

// The byte offset of the first scan's start (SOS) after the header blocks.
export function startOfScan(image: Uint8Array): number {
  for (let at = 2; at < image.length - 1; at++) if (image[at] === 0xff && image[at + 1] === 0xda) return at;
  throw new Error("no scan");
}

export function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const body = concat(ascii(type), data);
  return concat(u32be(data.length), body, u32be(crc32(body)));
}

function crc32(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of data) {
    crc ^= byte;
    for (let k = 0; k < 8; k++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return (crc ^ 0xffffffff) >>> 0;
}

// Inserts chunks into a PNG after its IHDR (8-byte signature + 25-byte IHDR chunk).
export const intoPng = (base: Uint8Array, ...chunks: Uint8Array[]) => concat(base.subarray(0, 33), ...chunks, base.subarray(33));

export function webpChunk(fourcc: string, data: Uint8Array): Uint8Array {
  return concat(ascii(fourcc), u32le(data.length), data, data.length % 2 ? Uint8Array.of(0) : new Uint8Array());
}

export const riff = (...chunks: Uint8Array[]) => {
  const body = concat(ascii("WEBP"), ...chunks);
  return concat(ascii("RIFF"), u32le(body.length), body);
};

// The extended WebP header: flags, then the canvas width-1 and height-1 in 24 bits each.
export const vp8x = (flags: number) => webpChunk("VP8X", concat(Uint8Array.of(flags, 0, 0, 0), Uint8Array.of(1, 0, 0), Uint8Array.of(1, 0, 0)));
export const webpImageChunk = webp.subarray(12);

// The same image with other dimensions written in its header (JPEG's first frame, PNG's IHDR, the
// lossless WebP's VP8L header, at most 16384 a side); the pixels stay 2×2, as a decompression bomb's would.
export function resized(image: Uint8Array, width: number, height: number): Uint8Array {
  const out = image.slice();
  const view = new DataView(out.buffer);
  if (out[0] === 0x89) {
    view.setUint32(16, width);
    view.setUint32(20, height);
  } else if (out[0] === 0xff) {
    const frame = out.findIndex((byte, i) => byte === 0xff && out[i + 1]! >= 0xc0 && out[i + 1]! <= 0xc2);
    view.setUint16(frame + 5, height);
    view.setUint16(frame + 7, width);
  } else {
    view.setUint32(21, (view.getUint32(21, true) & 0xf0000000) | (width - 1) | ((height - 1) << 14), true);
  }
  return out;
}
