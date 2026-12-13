import type JSZip from "jszip";

const utf8 = new TextEncoder();

/** Encode a complete XML part before JSZip chunks it. Splitting a JS
 * string first can put the two halves of a surrogate pair in separate
 * chunks and replace both with U+FFFD during UTF-8 encoding. */
export function writeXmlPart(zip: JSZip, path: string, xml: string) {
  zip.file(path, utf8.encode(xml));
}
