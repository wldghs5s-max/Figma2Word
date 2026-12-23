import type { CanvasMathAtom } from "../types.js";

export function wordEquation(atoms: CanvasMathAtom[], escape: (s: string) => string) {
  function group(tag: string, args: CanvasMathAtom[]) {
    return "<m:" + tag + ">" + args.map(write).join("") + "</m:" + tag + ">";
  }
  function write(a: CanvasMathAtom): string {
    switch (a.kind) {
      case "text": return '<m:r><m:t xml:space="preserve">' + escape(a.value) + '</m:t></m:r>';
      case "fraction": return "<m:f>" + group("num", a.numerator) + group("den", a.denominator) + "</m:f>";
      case "matrix": {
        const groups = a.columns ?? [{ count: a.rows[0].length, align: "center" }];
        const columns = "<m:mPr><m:mcs>" + groups.map(g => '<m:mc><m:mcPr><m:count m:val="' + g.count +
          '"/><m:mcJc m:val="' + escape(g.align) + '"/></m:mcPr></m:mc>').join("") + "</m:mcs></m:mPr>";
        return "<m:m>" + columns + a.rows.map(row =>
          "<m:mr>" + row.map(cell => group("e", cell)).join("") + "</m:mr>").join("") + "</m:m>";
      }
      case "function": return "<m:func>" + group("fName", a.name) + group("e", a.argument) + "</m:func>";
      case "nary":
        return '<m:nary><m:naryPr><m:chr m:val="' + escape(a.operator) + '"/>' +
          (a.placement ? '<m:limLoc m:val="' + escape(a.placement) + '"/>' : "") +
          (a.lower ? "" : '<m:subHide m:val="1"/>') + (a.upper ? "" : '<m:supHide m:val="1"/>') +
          "</m:naryPr>" + group("sub", a.lower ?? []) + group("sup", a.upper ?? []) +
          group("e", a.body) + "</m:nary>";
      case "radical": return "<m:rad>" + (a.degree ? "" : '<m:radPr><m:degHide m:val="1"/></m:radPr>') +
        group("deg", a.degree ?? []) + group("e", a.body) + "</m:rad>";
      case "scripts": {
        const tag = a.sub ? a.sup ? "sSubSup" : "sSub" : "sSup";
        return "<m:" + tag + ">" + group("e", a.base) + (a.sub ? group("sub", a.sub) : "") +
          (a.sup ? group("sup", a.sup) : "") + "</m:" + tag + ">";
      }
      case "delimiter": return '<m:d><m:dPr><m:begChr m:val="' + escape(a.open) + '"/><m:sepChr m:val="' +
        escape(a.separator) + '"/><m:endChr m:val="' + escape(a.close) + '"/></m:dPr>' +
        a.items.map(item => group("e", item)).join("") + "</m:d>";
    }
  }
  return '<m:oMath xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math">' +
    atoms.map(write).join("") + "</m:oMath>";
}
