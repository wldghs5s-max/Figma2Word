import type { CanvasMathAtom } from "../types.js";
import { parseXmlAttributes, unescapeXmlEntities } from "./wordXml.js";

interface Node {
  name: string;
  tag: string;
  children: Node[];
  text: string;
}

function invalid(reason: string): never {
  throw new Error("[CONTENT_LOSS] Word equation: " + reason);
}

/** Read a single, namespace-normalized expression. Do not put arbitrary
 * XML into the IR or the output. Reject unknown operators, not just their
 * children, since the same operands could mean a different operation. */
export function parseWordEquation(xml: string): CanvasMathAtom[] {
  const root: Node = { name: "", tag: "", children: [], text: "" };
  const stack = [root];
  let cursor = 0;
  for (const match of xml.matchAll(/<(\/?)([^\s/>]+)[^>]*>/g)) {
    const [tag, end, name] = match;
    const node = stack.at(-1)!;
    const value = xml.slice(cursor, match.index);
    if (node.name === "m:t") node.text += unescapeXmlEntities(value);
    else if (value.trim()) invalid("unexpected text.");
    cursor = match.index + tag.length;
    if (end) {
      if (node.name !== name) invalid("unmatched closing tag.");
      stack.pop();
    } else {
      if (stack.length > 40) invalid("nesting too deep.");
      const child: Node = { name, tag, children: [], text: "" };
      node.children.push(child);
      if (!tag.endsWith("/>")) stack.push(child);
    }
  }
  if (stack.length !== 1 || root.children.length !== 1 || root.children[0].name !== "m:oMath") invalid("incomplete expression.");
  return sequence(root.children[0]);
}

function property(node: Node, name: string) {
  const tag = node.children.find(c => c.name === node.name + "Pr")?.children.find(c => c.name === "m:" + name)?.tag;
  return tag ? parseXmlAttributes(tag)["m:val"] ?? "" : undefined;
}

function hidden(node: Node, key: string): boolean {
  const value = property(node, key);
  if (value === undefined || /^(0|off|false)$/i.test(value)) return false;
  if (/^(1|on|true|)$/i.test(value)) return true;
  return invalid("invalid visibility property.");
}

function operands(node: Node, names: string[]): CanvasMathAtom[][] {
  const args = node.children.filter(child => child.name !== node.name + "Pr");
  if (args.length !== names.length || args.some((child, i) => child.name !== "m:" + names[i])) {
    invalid("incomplete or unexpected operands in " + node.name);
  }
  return args.map(sequence);
}

function sequence(node: Node): CanvasMathAtom[] {
  return node.children.flatMap((child): CanvasMathAtom[] => {
    switch (child.name) {
      case "m:r": {
        const value = child.children.map(t => {
          if (t.name === "m:rPr" || t.name === "w:rPr") return "";
          if (t.name !== "m:t" || t.children.length) invalid("unsupported run content.");
          return t.text;
        }).join("");
        return value ? [{ kind: "text", value }] : [];
      }
      case "m:f": {
        if (property(child, "type") === "noBar") invalid("barless fraction.");
        const [numerator, denominator] = operands(child, ["num", "den"]);
        return [{ kind: "fraction", numerator, denominator }];
      }
      case "m:sSub": case "m:sSup": case "m:sSubSup": {
        const hasSub = child.name !== "m:sSup", hasSup = child.name !== "m:sSub";
        const args = operands(child, ["e", ...(hasSub ? ["sub"] : []), ...(hasSup ? ["sup"] : [])]);
        return [{ kind: "scripts", base: args[0], sub: hasSub ? args[1] : undefined, sup: hasSup ? args.at(-1) : undefined }];
      }
      case "m:m": {
        const rows = child.children.filter(c => c.name !== "m:mPr");
        const columns = rows[0]?.children.length;
        if (!columns || rows.some(r => r.name !== "m:mr" || r.children.length !== columns)) {
          invalid("empty or uneven matrix.");
        }
        const names = Array<string>(columns).fill("e");
        const spec = child.children.find(c => c.name === "m:mPr")?.children.find(c => c.name === "m:mcs");
        const groups = spec?.children.map(c => {
          const count = Number(property(c, "count") ?? "1");
          const align = property(c, "mcJc") ?? "center";
          if (c.name !== "m:mc" || !Number.isSafeInteger(count) || count < 1 ||
              (align !== "left" && align !== "center" && align !== "right")) invalid("invalid matrix columns.");
          return { count, align } as const;
        });
        if (groups && groups.reduce((n,g) => n + g.count, 0) !== columns) invalid("inconsistent matrix columns.");
        return [{ kind: "matrix", rows: rows.map(r => operands(r, names)), columns: groups }];
      }
      case "m:func": {
        const [name, argument] = operands(child, ["fName", "e"]);
        if (!name.length) invalid("missing function name.");
        return [{ kind: "function", name, argument }];
      }
      case "m:nary": {
        const operator = property(child, "chr") ?? "∫";
        const value = property(child, "limLoc");
        if (Array.from(operator).length !== 1 || !operator.trim()) invalid("invalid operator.");
        const placement = value === "subSup" || value === "undOvr" ? value :
          value === undefined ? undefined : invalid("invalid limit placement.");
        const [lower, upper, body] = operands(child, ["sub", "sup", "e"]);
        return [{ kind: "nary", operator, placement, body,
          lower: hidden(child, "subHide") ? undefined : lower,
          upper: hidden(child, "supHide") ? undefined : upper }];
      }
      case "m:rad": {
        const [degree, body] = operands(child, ["deg", "e"]);
        const show = degree.length && !hidden(child, "degHide");
        return [{ kind: "radical", degree: show ? degree : undefined, body }];
      }
      case "m:d": {
        const count = child.children.filter(c => c.name === "m:e").length;
        if (!count) invalid("missing delimiter operand.");
        return [{ kind: "delimiter", open: property(child, "begChr") ?? "(", close: property(child, "endChr") ?? ")",
          separator: property(child, "sepChr") ?? "|", items: operands(child, Array(count).fill("e")) }];
      }
      default: return invalid("unsupported expression element " + child.name);
    }
  });
}
