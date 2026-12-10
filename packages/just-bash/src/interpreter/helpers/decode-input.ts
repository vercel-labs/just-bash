import { decodeBytesToUtf8, unsafeBytesFromLatin1 } from "../../encoding.js";

const UTF8_BOM_BYTES = "\xef\xbb\xbf";

export function decodeInputBytes(bytes: string): string {
  const decoded = decodeBytesToUtf8(unsafeBytesFromLatin1(bytes));
  if (decoded !== bytes && bytes.startsWith(UTF8_BOM_BYTES)) {
    return `\uFEFF${decoded}`;
  }
  return decoded;
}
