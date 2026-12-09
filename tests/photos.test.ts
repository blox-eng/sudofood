import { describe, expect, it } from "vitest";
import { stripMetadata } from "../src/photos/strip.ts";
import {
  commentSegment,
  concat,
  exifWithGps,
  fakeGps,
  intoJpeg,
  intoPng,
  iptcSegment,
  jpeg,
  jpegSegment,
  orientationOnly,
  png,
  pngChunk,
  progressiveJpeg,
  resized,
  riff,
  startOfScan,
  vp8x,
  webp,
  webpChunk,
  webpImageChunk,
  xmpSegment,
} from "./fixtures/images.ts";

const ascii = (text: string) => new TextEncoder().encode(text);
const latin1 = (data: Uint8Array) => new TextDecoder("latin1").decode(data);

describe("stripping metadata", () => {
  it("drops a JPEG's EXIF (with GPS), XMP, IPTC and comment blocks, keeps Orientation, and leaves the scan byte-equal", () => {
    const hostile = intoJpeg(jpeg, exifWithGps(6), xmpSegment, iptcSegment, commentSegment);
    const out = stripMetadata(hostile)!;
    expect(out.type).toBe("image/jpeg");
    expect(out.bytes).toEqual(intoJpeg(jpeg, orientationOnly(6)));
    expect(latin1(out.bytes)).not.toContain("FAKE-GPS");
    expect(out.bytes.subarray(startOfScan(out.bytes))).toEqual(jpeg.subarray(startOfScan(jpeg)));
  });

  it("writes no EXIF block when the photo has no Orientation", () => {
    expect(stripMetadata(intoJpeg(jpeg, exifWithGps()))!.bytes).toEqual(jpeg);
  });

  it("drops blocks between the scans of a progressive JPEG", () => {
    const at = startOfScan(progressiveJpeg) + 20;
    const second = progressiveJpeg.indexOf(0xda, at) - 1; // the next scan's marker
    const hostile = concat(progressiveJpeg.subarray(0, second), commentSegment, iptcSegment, progressiveJpeg.subarray(second));
    expect(stripMetadata(hostile)!.bytes).toEqual(progressiveJpeg);
  });

  it("drops anything after the JPEG's end: an appended zip or web page", () => {
    const polyglot = concat(jpeg, ascii("PK\x03\x04 zip <html><script>alert(1)</script></html>"));
    expect(stripMetadata(polyglot)!.bytes).toEqual(jpeg);
  });

  it("drops PNG eXIf, tEXt, iTXt, zTXt and tIME chunks and keeps the image data byte-equal", () => {
    const hostile = intoPng(
      png,
      pngChunk("eXIf", exifWithGps(6).subarray(10)),
      pngChunk("tEXt", ascii(`Location\0${fakeGps}`)),
      pngChunk("iTXt", ascii(`XML:com.adobe.xmp\0\0\0\0\0${fakeGps}`)),
      pngChunk("zTXt", ascii("Comment\0\0x")),
      pngChunk("tIME", Uint8Array.of(7, 234, 12, 8, 12, 0, 0)),
    );
    const out = stripMetadata(concat(hostile, ascii("<html>")))!;
    expect(out.type).toBe("image/png");
    expect(out.bytes).toEqual(png);
  });

  it("drops WebP EXIF and XMP chunks, clears their flags, and keeps the image data byte-equal", () => {
    const hostile = riff(vp8x(0x08 | 0x04), webpImageChunk, webpChunk("EXIF", exifWithGps(6).subarray(10)), webpChunk("XMP ", ascii(fakeGps)));
    const out = stripMetadata(hostile)!;
    expect(out.type).toBe("image/webp");
    expect(out.bytes).toEqual(riff(vp8x(0), webpImageChunk));
    expect(stripMetadata(webp)!.bytes).toEqual(webp);
  });

  it("drops a JFXX thumbnail (a whole JPEG with its own GPS) and anything after the JFIF header", () => {
    const thumbnail = intoJpeg(jpeg, exifWithGps(6));
    const jfxx = jpegSegment(0xe0, concat(ascii("JFXX\0"), Uint8Array.of(0x10), thumbnail));
    const jfifWithExtra = jpegSegment(0xe0, concat(jpeg.subarray(6, 18), Uint8Array.of(0, 0), ascii(`left over ${fakeGps}`)));
    const hostile = concat(jpeg.subarray(0, 2), jfifWithExtra, jfxx, jpeg.subarray(20));
    const out = stripMetadata(hostile)!;
    expect(out.bytes).toEqual(jpeg);
    expect(latin1(out.bytes)).not.toContain("FAKE-GPS");
    expect(latin1(out.bytes)).not.toContain("Exif");
  });

  it("drops a JFIF header's own thumbnail and keeps the fixed 16-byte header", () => {
    const withThumbnail = jpegSegment(0xe0, concat(jpeg.subarray(6, 18), Uint8Array.of(1, 1), Uint8Array.of(1, 2, 3)));
    expect(stripMetadata(concat(jpeg.subarray(0, 2), withThumbnail, jpeg.subarray(20)))!.bytes).toEqual(jpeg);
  });

  it("takes Orientation from a later EXIF block when the first cannot be read", () => {
    const broken = jpegSegment(0xe1, concat(ascii("Exif\0\0MM\0*"), Uint8Array.of(0, 0, 0xff, 0xff)));
    expect(stripMetadata(intoJpeg(jpeg, broken, exifWithGps(3)))!.bytes).toEqual(intoJpeg(jpeg, orientationOnly(3)));
  });

  it("refuses what is not a JPEG, PNG or WebP by its bytes", () => {
    const refused = {
      pdf: ascii("%PDF-1.7\n1 0 obj << >> endobj\n%%EOF"),
      gif: ascii("GIF89a\x01\x00\x01\x00\x00\x00\x00;"),
      svg: ascii('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'),
      html: ascii("<!doctype html><script>alert(1)</script>"),
      empty: new Uint8Array(),
      "a truncated JPEG": jpeg.subarray(0, 300),
      "a JPEG without its end": jpeg.subarray(0, jpeg.length - 2),
      "a JPEG with a block running past the end": concat(jpeg.subarray(0, 20), Uint8Array.of(0xff, 0xe1, 0xff, 0xff, 1, 2)),
      "a JPEG with no frame": concat(jpeg.subarray(0, 20), jpeg.subarray(startOfScan(jpeg))),
      "a truncated PNG": png.subarray(0, 50),
      "a PNG without IHDR first": concat(png.subarray(0, 8), png.subarray(33)),
      "a PNG with a chunk running past the end": concat(png.subarray(0, 33), Uint8Array.of(0x7f, 0xff, 0xff, 0xff), ascii("IDAT")),
      "a truncated WebP": webp.subarray(0, 30),
      "a WebP with no image": riff(vp8x(0), webpChunk("EXIF", ascii(fakeGps))),
      "a RIFF that is not WebP": concat(ascii("RIFF"), webp.subarray(4, 8), ascii("WAVE"), webp.subarray(12)),
      "a JPEG with a reserved marker": intoJpeg(jpeg, jpegSegment(0xf0, ascii("x"))),
      "a JPEG with a reserved JPG marker": intoJpeg(jpeg, jpegSegment(0xc8, ascii("x"))),
      "a JPEG-looking PDF": concat(Uint8Array.of(0xff, 0xd8, 0xff), ascii("%PDF-1.7")),
    };
    for (const [name, data] of Object.entries(refused)) expect(stripMetadata(data), name).toBeUndefined();
  });

  it("drops a malformed EXIF block and keeps the photo", () => {
    const broken = jpegSegment(0xe1, concat(ascii("Exif\0\0MM\0*"), Uint8Array.of(0, 0, 0xff, 0xff)));
    expect(stripMetadata(intoJpeg(jpeg, broken))!.bytes).toEqual(jpeg);
  });
});

describe("reading a photo's dimensions from its headers", () => {
  it("reads JPEG, PNG and WebP sizes without decoding", () => {
    for (const image of [jpeg, png, webp]) {
      expect(stripMetadata(resized(image, 6000, 4000))).toMatchObject({ width: 6000, height: 4000 });
    }
  });

  it("takes the larger of a WebP canvas and its image", () => {
    const canvas = webpChunk("VP8X", Uint8Array.of(0, 0, 0, 0, 0xff, 0xff, 0, 0x01, 0, 0));
    expect(stripMetadata(riff(canvas, webpImageChunk))).toMatchObject({ width: 65536, height: 2 });
  });

  it("refuses a JPEG frame whose height comes later, so no size hides", () => {
    expect(stripMetadata(resized(jpeg, 2, 0))).toBeUndefined();
  });
});
