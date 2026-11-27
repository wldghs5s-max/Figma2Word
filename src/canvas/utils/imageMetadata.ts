const mimeByExtension: Record<string, string> = {
  png: "image/png", jpg: "image/jpeg", gif: "image/gif", bmp: "image/bmp",
  tif: "image/tiff", webp: "image/webp", svg: "image/svg+xml",
  emf: "image/x-emf", wmf: "image/x-wmf",
};

function canonicalExtension(bytes: Uint8Array, mime?: string, name?: string): string {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return "png";
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "jpg";
  if (bytes.length >= 6 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) return "gif";
  if (bytes[0] === 0x42 && bytes[1] === 0x4d) return "bmp";
  if (String.fromCharCode(...bytes.subarray(0, 4)) === "RIFF" && String.fromCharCode(...bytes.subarray(8, 12)) === "WEBP") return "webp";
  if ((bytes[0] === 73 && bytes[1] === 73 && bytes[2] === 42 && bytes[3] === 0) ||
    (bytes[0] === 77 && bytes[1] === 77 && bytes[2] === 0 && bytes[3] === 42)) return "tif";
  const declared = mime?.split(";")[0].trim().toLowerCase();
  if (declared === "image/jpg" || declared === "image/pjpeg") return "jpg";
  if (declared === "image/x-ms-bmp") return "bmp";
  const known = Object.keys(mimeByExtension).find(ext => mimeByExtension[ext] === declared);
  if (known) return known;
  const ext = name?.split(".").pop()?.toLowerCase() ?? "";
  if (ext === "jpeg") return "jpg";
  if (ext === "tiff") return "tif";
  return Object.hasOwn(mimeByExtension, ext) ? ext : "bin";
}

export function imageFormat(bytes: Uint8Array, mime?: string, name?: string) {
  const ext = canonicalExtension(bytes, mime, name);
  return { ext, mimeType: mimeByExtension[ext] ?? "application/octet-stream" };
}

/** Read intrinsic dimensions without decoding or resampling the image. */
export function imageDimensions(bytes?: Uint8Array): { width: number; height: number } {
  if (bytes) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const ext = canonicalExtension(bytes);
    if (ext === "png" && bytes.length >= 24) return { width: view.getUint32(16), height: view.getUint32(20) };
    if (ext === "gif" && bytes.length >= 10) return { width: view.getUint16(6, true), height: view.getUint16(8, true) };
    if (ext === "bmp" && bytes.length >= 26) {
      if (view.getUint32(14, true) === 12) return { width: view.getUint16(18, true), height: view.getUint16(20, true) };
      return { width: view.getInt32(18, true), height: Math.abs(view.getInt32(22, true)) };
    }
    if (ext === "jpg") {
      let offset = 2;
      while (offset + 3 < bytes.length && bytes[offset] === 0xff) {
        while (bytes[offset] === 0xff) offset++;
        const marker = bytes[offset++];
        if (marker === 0xda || marker === 0xd9 || offset + 2 > bytes.length) break;
        if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
        const size = view.getUint16(offset);
        if (size < 2 || offset + size > bytes.length) break;
        if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker) && size >= 7) {
          return { width: view.getUint16(offset + 5), height: view.getUint16(offset + 3) };
        }
        offset += size;
      }
    }
  }
  return { width: 0, height: 0 };
}
