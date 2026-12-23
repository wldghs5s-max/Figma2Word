import type { CanvasMathAtom } from "../types.js";

/** Keep operands grouped even when the destination can only edit text. */
export function equationText(atoms: CanvasMathAtom[]): string {
  return atoms.map(atom => {
    switch (atom.kind) {
      case "text": return atom.value;
      case "matrix": return "[" + atom.rows.map(row => "[" + row.map(equationText).join(", ") + "]").join(", ") + "]";
      case "function": {
        const argument = equationText(atom.argument);
        const grouped = atom.argument.length === 1 && atom.argument[0].kind === "delimiter" &&
          atom.argument[0].open && atom.argument[0].close;
        return equationText(atom.name) + (grouped ? argument : "(" + argument + ")");
      }
      case "nary": return atom.operator +
        (atom.lower?.length ? "_(" + equationText(atom.lower) + ")" : "") +
        (atom.upper?.length ? "^(" + equationText(atom.upper) + ")" : "") +
        "(" + equationText(atom.body) + ")";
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
      case "matrix": {
        let total = 0;
        for (const row of atom.rows) {
          let tallest = 0;
          for (const cell of row) tallest = Math.max(tallest, equationHeightEm(cell));
          total += tallest;
        }
        height = Math.max(height, total);
        break;
      }
      case "function":
        height = Math.max(height, equationHeightEm(atom.name), equationHeightEm(atom.argument));
        break;
      case "nary": {
        // Allow a script-sized row on each visible side of the enlarged operator.
        const scale = atom.placement === "subSup" ? 0.5 : 0.7;
        const limit = (x?: CanvasMathAtom[]) => x?.length ? scale * equationHeightEm(x) : 0;
        height = Math.max(height, equationHeightEm(atom.body), 1.6 + limit(atom.lower) + limit(atom.upper));
        break;
      }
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
