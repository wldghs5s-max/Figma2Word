import type { CanvasMathAtom } from "../types.js";

export function wordEquation(atoms: CanvasMathAtom[], escape: (s: string) => string) {
  function group(tag: string, args: CanvasMathAtom[]) {
    return "<m:" + tag + ">" + args.map(write).join("") + "</m:" + tag + ">";
  }
  function write(a: CanvasMathAtom): string {
    switch (a.kind) {
      case "text": return '<m:r><m:t xml:space="preserve">' + escape(a.value) + '</m:t></m:r>';
      case "fraction": return "<m:f>" + group("num", a.numerator) + group("den", a.denominator) + "</m:f>";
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
