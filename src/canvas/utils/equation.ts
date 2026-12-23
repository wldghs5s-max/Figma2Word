import type { CanvasMathAtom } from "../types.js";

/** Keep operands grouped even when the destination can only edit text. */
export function equationText(atoms: CanvasMathAtom[]): string {
  return atoms.map(atom => {
    switch (atom.kind) {
      case "text": return atom.value;
      case "fraction": return "(" + equationText(atom.numerator) + ")/(" + equationText(atom.denominator) + ")";
      case "radical": return (atom.degree ? "root[" + equationText(atom.degree) + "]" : "√") + "(" + equationText(atom.body) + ")";
      case "scripts": {
        const base = equationText(atom.base);
        return ([...base].length > 1 ? "(" + base + ")" : base) +
          (atom.sub ? "_(" + equationText(atom.sub) + ")" : "") + (atom.sup ? "^(" + equationText(atom.sup) + ")" : "");
      }
      case "delimiter": return atom.open + atom.items.map(equationText).join(atom.separator) + atom.close;
    }
  }).join("");
}

/** A stacked fraction consumes two line boxes. Reserve a short rule gap
 * per level. This is a layout estimate, independent of the fallback text. */
export function equationHeightEm(atoms: CanvasMathAtom[]): number {
  let height = 1.2;
  for (const atom of atoms) {
    switch (atom.kind) {
      case "fraction":
        height = Math.max(height, equationHeightEm(atom.numerator) + equationHeightEm(atom.denominator) + 0.2);
        break;
      case "radical": height = Math.max(height, equationHeightEm(atom.body)); break;
      case "scripts": height = Math.max(height, equationHeightEm(atom.base)); break;
      case "delimiter":
        for (const item of atom.items) height = Math.max(height, equationHeightEm(item));
        break;
    }
  }
  return height;
}
