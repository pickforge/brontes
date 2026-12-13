/**
 * Strict XML parser for saved `uiautomator dump` hierarchies.
 * Rejects truncated trees, unclosed or mismatched tags, malformed comments,
 * duplicate attributes, invalid character references, and non-hierarchy roots
 * while ignoring well-formed XML 1.0 comments so commented-out nodes are never
 * analyzed as real controls.
 */
import type { UiHierarchy, UiNode } from "./ui-tree-parse.js";

const MAX_XML_DEPTH = 512;
const XML_DECL_RE =
  /<\?xml[ \t\r\n]+version[ \t\r\n]*=[ \t\r\n]*(?:"1\.[0-9]+"|'1\.[0-9]+')(?:[ \t\r\n]+encoding[ \t\r\n]*=[ \t\r\n]*(?:"([A-Za-z][A-Za-z0-9._-]*)"|'([A-Za-z][A-Za-z0-9._-]*)'))?(?:[ \t\r\n]+standalone[ \t\r\n]*=[ \t\r\n]*(?:"(?:yes|no)"|'(?:yes|no)'))?[ \t\r\n]*\?>/y;
const XML_ENTITIES = new Map<string, string>([
  ["amp", "&"],
  ["lt", "<"],
  ["gt", ">"],
  ["quot", '"'],
  ["apos", "'"],
]);

function isXmlSpace(ch: string | undefined): boolean {
  return ch === " " || ch === "\t" || ch === "\n" || ch === "\r";
}

function isValidXmlCharCode(cp: number): boolean {
  if (cp === 0x9 || cp === 0xa || cp === 0xd) return true;
  if (cp >= 0x20 && cp <= 0xd7ff) return true;
  if (cp >= 0xe000 && cp <= 0xfffd) return true;
  return cp >= 0x10000 && cp <= 0x10ffff;
}

function hasOnlyValidXmlChars(xml: string, start: number): boolean {
  for (let i = start; i < xml.length; i += 1) {
    const code = xml.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const low = xml.charCodeAt(i + 1);
      if (low < 0xdc00 || low > 0xdfff) return false;
      i += 1;
      continue;
    }
    if (!isValidXmlCharCode(code)) return false;
  }
  return true;
}

function decodeXmlEntity(token: string): string | null {
  const named = XML_ENTITIES.get(token);
  if (named !== undefined) return named;
  if (token.startsWith("#x")) {
    const hex = token.slice(2);
    if (!/^[0-9A-Fa-f]+$/.test(hex)) return null;
    const cp = Number.parseInt(hex, 16);
    return isValidXmlCharCode(cp) ? String.fromCodePoint(cp) : null;
  }
  if (token.startsWith("#")) {
    const dec = token.slice(1);
    if (!/^[0-9]+$/.test(dec)) return null;
    const cp = Number.parseInt(dec, 10);
    return isValidXmlCharCode(cp) ? String.fromCodePoint(cp) : null;
  }
  return null;
}

function decodeStrictXmlAttrValue(raw: string): string | null {
  if (raw.includes("<")) return null;
  let out = "";
  let i = 0;
  while (i < raw.length) {
    const amp = raw.indexOf("&", i);
    if (amp === -1) return out + raw.slice(i);
    out += raw.slice(i, amp);
    const semi = raw.indexOf(";", amp + 1);
    if (semi === -1) return null;
    const decoded = decodeXmlEntity(raw.slice(amp + 1, semi));
    if (decoded === null) return null;
    out += decoded;
    i = semi + 1;
  }
  return out;
}

function skipWs(xml: string, pos: number): number {
  while (pos < xml.length && isXmlSpace(xml[pos])) pos += 1;
  return pos;
}

function skipXmlComment(xml: string, pos: number): number | null {
  const close = xml.indexOf("-->", pos + 4);
  if (close === -1) return null;
  const body = xml.slice(pos + 4, close);
  if (body.includes("--") || body.endsWith("-")) return null;
  return close + 3;
}

function readXmlName(xml: string, pos: number): { name: string; next: number } | null {
  const re = /[A-Za-z_][\w:.-]*/y;
  re.lastIndex = pos;
  const match = re.exec(xml);
  return match !== null ? { name: match[0], next: re.lastIndex } : null;
}

function readXmlAttrPair(
  xml: string,
  pos: number,
): { name: string; value: string; next: number } | null {
  const nameToken = readXmlName(xml, pos);
  if (nameToken === null) return null;
  let i = skipWs(xml, nameToken.next);
  if (xml[i] !== "=") return null;
  i = skipWs(xml, i + 1);
  const quote = xml[i];
  if (quote !== '"' && quote !== "'") return null;
  const close = xml.indexOf(quote, i + 1);
  if (close === -1) return null;
  const value = decodeStrictXmlAttrValue(xml.slice(i + 1, close));
  if (value === null) return null;
  return { name: nameToken.name, value, next: close + 1 };
}

function readXmlOpenTagTail(
  xml: string,
  start: number,
): { attrs: Record<string, string>; selfClosing: boolean; next: number } | null {
  const seen = new Set<string>();
  const attrs: Record<string, string> = Object.create(null) as Record<string, string>;
  let pos = start;
  while (pos < xml.length) {
    const afterWs = skipWs(xml, pos);
    if (xml[afterWs] === ">") return { attrs, selfClosing: false, next: afterWs + 1 };
    if (xml[afterWs] === "/" && xml[afterWs + 1] === ">") {
      return { attrs, selfClosing: true, next: afterWs + 2 };
    }
    if (afterWs === pos) return null;
    const pair = readXmlAttrPair(xml, afterWs);
    if (pair === null || seen.has(pair.name)) return null;
    seen.add(pair.name);
    attrs[pair.name] = pair.value;
    pos = pair.next;
  }
  return null;
}

interface StrictElem {
  name: "hierarchy" | "node";
  attrs: Record<string, string>;
  children: UiNode[];
}

function stripXmlProlog(xml: string): number | null {
  const start = xml.startsWith("\uFEFF") ? 1 : 0;
  if (!hasOnlyValidXmlChars(xml, start)) return null;
  let pos = start;
  if (xml.startsWith("<?xml", pos)) {
    XML_DECL_RE.lastIndex = pos;
    const match = XML_DECL_RE.exec(xml);
    if (match === null) return null;
    const declaredEncoding = match[1] ?? match[2];
    if (declaredEncoding !== undefined && declaredEncoding.toLowerCase() !== "utf-8") {
      return null;
    }
    pos = XML_DECL_RE.lastIndex;
  }
  return skipWs(xml, pos);
}

function readXmlCloseTag(xml: string, start: number, stack: StrictElem[]): number | null {
  const nameToken = readXmlName(xml, start);
  if (nameToken === null) return null;
  const afterWs = skipWs(xml, nameToken.next);
  if (xml[afterWs] !== ">") return null;
  const top = stack.pop();
  if (top === undefined || top.name !== nameToken.name) return null;
  return afterWs + 1;
}

interface ParseState {
  stack: StrictElem[];
  root: StrictElem | null;
  nodeCount: number;
}

function readXmlOpenTag(xml: string, start: number, state: ParseState): number | null {
  if (state.stack.length >= MAX_XML_DEPTH) return null;
  const nameToken = readXmlName(xml, start);
  if (nameToken === null) return null;
  const expected: "hierarchy" | "node" = state.stack.length === 0 ? "hierarchy" : "node";
  if (nameToken.name !== expected) return null;
  if (state.stack.length === 0 && state.root !== null) return null;
  const tail = readXmlOpenTagTail(xml, nameToken.next);
  if (tail === null) return null;
  const elem: StrictElem = { name: expected, attrs: tail.attrs, children: [] };
  if (expected === "hierarchy") {
    state.root = elem;
  } else {
    state.nodeCount += 1;
    state.stack.at(-1)!.children.push({ attrs: elem.attrs, children: elem.children });
  }
  if (!tail.selfClosing) state.stack.push(elem);
  return tail.next;
}

function stepStrictXmlTag(xml: string, pos: number, state: ParseState): number | null {
  if (xml.startsWith("<!--", pos)) return skipXmlComment(xml, pos);
  if (xml[pos + 1] === "/") return readXmlCloseTag(xml, pos + 2, state.stack);
  return readXmlOpenTag(xml, pos + 1, state);
}

/**
 * Strictly parse a complete `uiautomator dump` XML string into a `UiHierarchy`.
 * Returns `null` if the document is truncated, malformed, or does not have a
 * single balanced `<hierarchy>` root containing `<node>` elements.
 */
export function parseStrictUiHierarchy(xml: string): UiHierarchy | null {
  let pos = stripXmlProlog(xml);
  if (pos === null) return null;
  const state: ParseState = { stack: [], root: null, nodeCount: 0 };
  while (pos < xml.length) {
    pos = skipWs(xml, pos);
    if (pos >= xml.length) break;
    if (xml[pos] !== "<") return null;
    const next = stepStrictXmlTag(xml, pos, state);
    if (next === null) return null;
    pos = next;
  }
  if (state.root === null || state.stack.length !== 0) return null;
  const parsedRot = state.root.attrs.rotation;
  const rotation =
    parsedRot !== undefined && /^\d+$/.test(parsedRot) ? Number.parseInt(parsedRot, 10) : undefined;
  return {
    ...(rotation === undefined ? {} : { rotation }),
    roots: state.root.children,
    nodeCount: state.nodeCount,
  };
}
