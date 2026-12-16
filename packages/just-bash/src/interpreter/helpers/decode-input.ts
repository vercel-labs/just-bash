import {
  decodeBytesToUtf8,
  encodeUtf8ToBytes,
  latin1FromBytes,
  unsafeBytesFromLatin1,
} from "../../encoding.js";
import { FIRST_USER_FD } from "../fd-table.js";

const UTF8_BOM_BYTES = "\xef\xbb\xbf";

export function decodeInputBytes(bytes: string): string {
  const decoded = decodeBytesToUtf8(unsafeBytesFromLatin1(bytes));
  if (decoded !== bytes && bytes.startsWith(UTF8_BOM_BYTES)) {
    return `﻿${decoded}`;
  }
  return decoded;
}

export function encodeInputText(text: string): string {
  return latin1FromBytes(encodeUtf8ToBytes(text));
}

export function delimiterUnit(delimiter: string, textInput: boolean): string {
  const firstCodePoint = delimiter.codePointAt(0);
  if (firstCodePoint === undefined) return "\0";
  const firstChar = String.fromCodePoint(firstCodePoint);
  return textInput ? firstChar : encodeInputText(firstChar)[0];
}

export function isTextInputFd(fd: number | undefined): boolean {
  return fd !== undefined && fd >= FIRST_USER_FD;
}
