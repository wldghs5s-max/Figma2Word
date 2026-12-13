import {
  CanvasDocument,
  CanvasPage,
  CanvasElement,
  CanvasBounds,
  CanvasStyle,
  CanvasGradient,
  CanvasGradientStop,
  ScalePolicy,
  resolveScale,
  CanvasResource,
  GeometryProvenance,
} from "../types.js";
import {
  FigmaNode,
  FigmaBoundingBox,
  FigmaFileResponse,
  FigmaNodesResponse,
} from "../../parser/types.js";
import { isA4Ratio } from "../../pipeline/index.js";
import { SvgPath } from "../geometry/svgPathParser.js";
import { clipLine } from "../geometry/lineGeometry.js";
import { decodeBase64, decodeDataUrl } from "../utils/binaryUtils.js";
import { imageFormat } from "../utils/imageMetadata.js";
import { analyzeFigmaImageTransform } from "../../fidelity/affineTransformEngine.js";
import { figmaTextRuns, figmaColorToHex } from "./figmaTextRuns.js";
import { layoutAxis } from "./figmaAutoLayout.js";
import { detectSemanticTable } from "./semanticTableDetector.js";

function lineDimensions(width: number, height: number, rotation = 0) {
  const angle = Math.abs(rotation) <= Math.PI * 2 + 0.01 ? -rotation : rotation * Math.PI / 180;
  // Legacy inputs can give a vertical divider an unrotated horizontal box.
  if (width > 0 && !height && Math.abs(Math.cos(angle)) < 1e-8) {
    return { width: 0, height: width, angle };
  }
  return { width, height, angle };
}

export interface FigmaCanvasParserOptions {
  imageMap?: Record<string, string>;
  selectedFrameIds?: string[];
  scalePolicy?: ScalePolicy;
  titleOverride?: string;
}

export interface SynthesizedVectorResult {
  path: string;
  provenance: GeometryProvenance;
  toString(): string;
}

function makeVectorResult(
  path: string,
  provenance: GeometryProvenance,
): SynthesizedVectorResult {
  return {
    path,
    provenance,
    toString() {
      return this.path;
    },
  };
}

export function synthesizeVectorIconPath(
  parentName: string,
  nodeName: string,
  wPt: number,
  hPt: number,
  hasFill: boolean,
  hasStroke: boolean,
  context?: {
    siblingIndex?: number;
    totalVectorSiblings?: number;
  },
): SynthesizedVectorResult {
  const nameLower = (parentName + " " + nodeName).toLowerCase();
  const totalSiblings = context?.totalVectorSiblings ?? 1;
  const siblingIdx = context?.siblingIndex ?? 0;

  // --- Multi-Vector Component Decompositions (A-04 Multi-child Deconfliction) ---
  if (totalSiblings > 1) {
    // 1. Extreme thin strokes in composite icons are always lines
    if ((wPt <= 2.5 && hPt > 2.5) || (wPt <= 1.0 && hPt >= 1.0)) {
      return makeVectorResult(
        "M 500 0 L 500 1000",
        "LOCALLY_RECOVERED_GEOMETRY",
      );
    }
    if ((hPt <= 2.5 && wPt > 2.5) || (hPt <= 1.0 && wPt >= 1.0)) {
      return makeVectorResult(
        "M 0 500 L 1000 500",
        "LOCALLY_RECOVERED_GEOMETRY",
      );
    }

    // 2. Tiny elements (dots, pupils, arrowhead hooks, check hooks)
    if (wPt <= 4.5 && hPt <= 4.5) {
      if (/\b(ccw|rotate-ccw)\b/i.test(nameLower)) {
        // CCW Arrowhead hook at top-left
        return makeVectorResult(
          "M 100 900 L 100 100 L 900 100",
          "LOCALLY_RECOVERED_GEOMETRY",
        );
      }
      if (/\b(cw|rotate-cw)\b/i.test(nameLower)) {
        // CW Arrowhead hook at top-right
        return makeVectorResult(
          "M 900 900 L 900 100 L 100 100",
          "LOCALLY_RECOVERED_GEOMETRY",
        );
      }
      if (/\b(rotate|refresh|reload|update)\b/i.test(nameLower)) {
        // Default Arrowhead hook at top-left
        return makeVectorResult(
          "M 100 900 L 100 100 L 900 100",
          "LOCALLY_RECOVERED_GEOMETRY",
        );
      }
      if (/\b(eye|view|visible)\b/i.test(nameLower)) {
        // Pupil circle
        return makeVectorResult(
          "M 500 200 C 665 200 800 335 800 500 C 800 665 665 800 500 800 C 335 800 200 665 200 500 C 200 335 335 200 500 200 Z",
          "LOCALLY_RECOVERED_GEOMETRY",
        );
      }
      if (/\b(check|tick)\b/i.test(nameLower)) {
        // Checkmark hook
        return makeVectorResult(
          "M 150 520 L 400 780 L 880 180",
          "LOCALLY_RECOVERED_GEOMETRY",
        );
      }
      // General bullet / dot
      return makeVectorResult(
        "M 500 100 C 720 100 900 280 900 500 C 900 720 720 900 500 900 C 280 900 100 720 100 500 C 100 280 280 100 500 100 Z",
        "LOCALLY_RECOVERED_GEOMETRY",
      );
    }

    // 2b. Composite search / magnifier (lens circle + diagonal handle bar)
    if (/\b(search|find|glass|magnif)\b/i.test(parentName)) {
      if (siblingIdx === 0) {
        // Lens circle
        return makeVectorResult(
          "M 420 180 C 552 180 660 288 660 420 C 660 552 552 660 420 660 C 288 660 180 552 180 420 C 180 288 288 180 420 180 Z",
          "LOCALLY_RECOVERED_GEOMETRY",
        );
      } else {
        // Diagonal handle bar
        return makeVectorResult(
          "M 590 590 L 850 850",
          "LOCALLY_RECOVERED_GEOMETRY",
        );
      }
    }

    // 3. Composite 'x' close icon (two diagonal crossed lines)
    if (/\b(x|close|cancel)\b/i.test(parentName) || /\bx\b/i.test(nodeName)) {
      if (siblingIdx % 2 === 0) {
        return makeVectorResult(
          "M 100 100 L 900 900",
          "LOCALLY_RECOVERED_GEOMETRY",
        );
      } else {
        return makeVectorResult(
          "M 900 100 L 100 900",
          "LOCALLY_RECOVERED_GEOMETRY",
        );
      }
    }

    // 4. Composite calendar (outer box + divider lines + binding rings)
    if (/\b(calendar|date)\b/i.test(parentName)) {
      if (wPt > 5 && hPt > 5) {
        return makeVectorResult(
          "M 150 200 L 850 200 L 850 880 L 150 880 Z",
          "LOCALLY_RECOVERED_GEOMETRY",
        );
      }
    }

    // 5. Composite rotate-ccw / rotate-cw (arc + arrowhead hook)
    if (/\b(ccw|rotate-ccw)\b/i.test(parentName)) {
      if (wPt > 5 && hPt > 5) {
        return makeVectorResult(
          "M 500 150 A 350 350 0 1 0 800 500",
          "LOCALLY_RECOVERED_GEOMETRY",
        );
      }
    }
    if (/\b(cw|rotate-cw)\b/i.test(parentName)) {
      if (wPt > 5 && hPt > 5) {
        return makeVectorResult(
          "M 500 150 A 350 350 0 1 1 200 500",
          "LOCALLY_RECOVERED_GEOMETRY",
        );
      }
    }
    if (/\b(rotate|refresh|reload|update)\b/i.test(parentName)) {
      if (wPt > 5 && hPt > 5) {
        return makeVectorResult(
          "M 250 400 A 350 350 0 1 1 200 600",
          "LOCALLY_RECOVERED_GEOMETRY",
        );
      }
    }

    // 6. Composite table / grid (outer box + horizontal / vertical dividers)
    if (/\b(table|grid)\b/i.test(parentName)) {
      if (wPt > 5 && hPt > 5) {
        return makeVectorResult(
          "M 150 150 L 850 150 L 850 850 L 150 850 Z",
          "LOCALLY_RECOVERED_GEOMETRY",
        );
      }
    }

    // 7. Composite upload / download
    if (/\bupload\b/i.test(parentName)) {
      if (wPt > 5 && hPt <= 5) {
        return makeVectorResult(
          "M 150 200 L 150 800 L 850 800 L 850 200",
          "LOCALLY_RECOVERED_GEOMETRY",
        );
      }
      if (wPt > 2.5 && hPt > 2.5) {
        return makeVectorResult(
          "M 150 700 L 500 300 L 850 700",
          "LOCALLY_RECOVERED_GEOMETRY",
        );
      }
    }
    if (/\bdownload\b/i.test(parentName)) {
      if (wPt > 5 && hPt <= 5) {
        return makeVectorResult(
          "M 150 200 L 150 800 L 850 800 L 850 200",
          "LOCALLY_RECOVERED_GEOMETRY",
        );
      }
      if (wPt > 2.5 && hPt > 2.5) {
        return makeVectorResult(
          "M 150 300 L 500 700 L 850 300",
          "LOCALLY_RECOVERED_GEOMETRY",
        );
      }
    }

    // 8. Composite pencil
    if (/\bpencil\b/i.test(parentName)) {
      if (wPt > 5 && hPt > 5) {
        return makeVectorResult(
          "M 180 820 L 180 660 L 640 200 L 800 360 L 340 820 Z",
          "LOCALLY_RECOVERED_GEOMETRY",
        );
      }
      return makeVectorResult(
        "M 600 240 L 760 400",
        "LOCALLY_RECOVERED_GEOMETRY",
      );
    }

    // 9. Composite eye
    if (/\beye\b/i.test(parentName)) {
      return makeVectorResult(
        "M 80 500 C 250 250 750 250 920 500 C 750 750 250 750 80 500 Z",
        "LOCALLY_RECOVERED_GEOMETRY",
      );
    }

    // 10. Composite circle-check (when inside multi-vector component)
    if (/\b(circle-check)\b/i.test(parentName)) {
      if ((siblingIdx === 0 && wPt > 6 && hPt > 6) || (wPt > 8 && hPt > 8)) {
        return makeVectorResult(
          "M 500 100 C 720 100 900 280 900 500 C 900 720 720 900 500 900 C 280 900 100 720 100 500 C 100 280 280 100 500 100 Z",
          "LOCALLY_RECOVERED_GEOMETRY",
        );
      }
      return makeVectorResult(
        "M 150 520 L 400 780 L 880 180",
        "LOCALLY_RECOVERED_GEOMETRY",
      );
    }
  }

  // --- Strict Semantic Icon Matching (A-03 Accurate Token Rules) ---
  // 1. Profile / User / Person / Avatar (Must precede generic file to avoid 'profile' -> 'file' bug)
  if (/\b(profile|user|person|avatar|account)\b/i.test(nameLower)) {
    return makeVectorResult(
      "M 500 180 C 580 180 640 240 640 320 C 640 400 580 460 500 460 C 420 460 360 400 360 320 C 360 240 420 180 500 180 Z M 240 820 C 240 660 360 580 500 580 C 640 580 760 660 760 820 Z",
      "SEMANTIC_APPROXIMATION",
    );
  }

  // 2. Alert / Warning / Triangle
  if (/\b(alert|warn|warning|triangle)\b/i.test(nameLower)) {
    return makeVectorResult(
      "M 500 60 L 950 920 L 50 920 Z M 500 380 L 500 640 M 500 780 L 500 840",
      "SEMANTIC_APPROXIMATION",
    );
  }

  // 2c. Circle-check (handles single unselected circle vectors where totalSiblings <= 1)
  if (
    /\b(circle-check)\b/i.test(parentName) ||
    /\b(circle-check)\b/i.test(nodeName)
  ) {
    if (totalSiblings <= 1 || (wPt > 6 && hPt > 6)) {
      return makeVectorResult(
        "M 500 100 C 720 100 900 280 900 500 C 900 720 720 900 500 900 C 280 900 100 720 100 500 C 100 280 280 100 500 100 Z",
        "LOCALLY_RECOVERED_GEOMETRY",
      );
    }
    return makeVectorResult(
      "M 150 520 L 400 780 L 880 180",
      "LOCALLY_RECOVERED_GEOMETRY",
    );
  }

  // 3. Check / Tick (standalone checkmarks, excluding circle-check)
  if (
    /\b(check|tick)\b/i.test(nameLower) &&
    !/\bcircle-check\b/i.test(nameLower)
  ) {
    return makeVectorResult(
      "M 150 520 L 400 780 L 880 180",
      "SEMANTIC_APPROXIMATION",
    );
  }

  // 4. Info
  if (/\b(info|information)\b/i.test(nameLower)) {
    return makeVectorResult(
      "M 500 50 C 748 50 950 252 950 500 C 950 748 748 950 500 950 C 252 950 50 748 50 500 C 50 252 252 50 500 50 Z M 500 280 L 500 340 M 500 460 L 500 740",
      "SEMANTIC_APPROXIMATION",
    );
  }

  // 5. File / Document (Bound to word boundary so 'profile' does NOT match)
  if (/\b(file|doc|document)\b/i.test(nameLower)) {
    return makeVectorResult(
      "M 200 80 L 620 80 L 820 280 L 820 920 L 200 920 Z M 620 80 L 620 280 L 820 280 M 340 480 L 680 480 M 340 640 L 680 640",
      "SEMANTIC_APPROXIMATION",
    );
  }

  // 6. Search / Magnifier
  if (/\b(search|find|glass|magnif)\b/i.test(nameLower)) {
    if (!hasFill) {
      return makeVectorResult(
        "M 420 180 C 552 180 660 288 660 420 C 660 552 552 660 420 660 C 288 660 180 552 180 420 C 180 288 288 180 420 180 Z M 590 590 L 850 850",
        "SEMANTIC_APPROXIMATION",
      );
    }
    return makeVectorResult(
      "M 420 150 C 569 150 690 271 690 420 C 690 485 667 544 629 591 L 860 822 C 875 837 875 862 860 877 C 845 892 820 892 805 877 L 574 646 C 530 679 476 700 417 700 C 268 700 147 579 147 430 C 147 281 268 160 417 160 Z M 417 240 C 312 240 227 325 227 430 C 227 535 312 620 417 620 C 522 620 607 535 607 430 C 607 325 522 240 417 240 Z",
      "SEMANTIC_APPROXIMATION",
    );
  }

  // 7a. Rotate CCW (Counter-Clockwise)
  if (/\b(ccw|rotate-ccw)\b/i.test(nameLower)) {
    return makeVectorResult(
      "M 500 150 A 350 350 0 1 0 800 500 M 500 50 L 500 250 L 650 150",
      "SEMANTIC_APPROXIMATION",
    );
  }

  // 7b. Rotate CW (Clockwise)
  if (/\b(cw|rotate-cw)\b/i.test(nameLower)) {
    return makeVectorResult(
      "M 500 150 A 350 350 0 1 1 200 500 M 500 50 L 500 250 L 350 150",
      "SEMANTIC_APPROXIMATION",
    );
  }

  // 7c. Rotate / Refresh / Reload / Update (Must match 'update' so it is not misidentified as 'date')
  if (/\b(rotate|refresh|reload|update)\b/i.test(nameLower)) {
    return makeVectorResult(
      "M 250 400 A 350 350 0 1 1 200 600 M 120 280 L 260 420 L 400 280",
      "SEMANTIC_APPROXIMATION",
    );
  }

  // 8. Calendar / Date (Bound to word boundary so 'update' does NOT match)
  if (/\b(calendar|date)\b/i.test(nameLower)) {
    return makeVectorResult(
      "M 150 220 L 850 220 L 850 880 L 150 880 Z M 300 100 L 300 280 M 700 100 L 700 280 M 150 380 L 850 380",
      "SEMANTIC_APPROXIMATION",
    );
  }

  // 9. Pencil / Edit
  if (/\b(pencil|edit|write)\b/i.test(nameLower)) {
    return makeVectorResult(
      "M 180 820 L 180 660 L 640 200 L 800 360 L 340 820 Z M 600 240 L 760 400",
      "SEMANTIC_APPROXIMATION",
    );
  }

  // 10. Close / X / Cancel
  if (/\b(close|cancel)\b/i.test(nameLower) || /\bx\b/i.test(nameLower)) {
    return makeVectorResult(
      "M 200 200 L 800 800 M 800 200 L 200 800",
      "SEMANTIC_APPROXIMATION",
    );
  }

  // 11. Eye / View
  if (/\b(eye|view|visible)\b/i.test(nameLower)) {
    return makeVectorResult(
      "M 80 500 C 250 250 750 250 920 500 C 750 750 250 750 80 500 Z M 500 350 C 417 350 350 417 350 500 C 350 583 417 650 500 650 C 583 650 650 583 650 500 C 650 417 583 350 500 350 Z",
      "SEMANTIC_APPROXIMATION",
    );
  }

  // 12. Bell / Notification
  if (/\b(bell|notice|alarm|notification)\b/i.test(nameLower)) {
    return makeVectorResult(
      "M 500 120 C 420 120 350 190 350 270 L 350 520 L 240 680 L 760 680 L 650 520 L 650 270 C 650 190 580 120 500 120 Z M 430 760 C 430 800 460 830 500 830 C 540 830 570 800 570 760 Z",
      "SEMANTIC_APPROXIMATION",
    );
  }

  // 13. Filter / Funnel
  if (/\b(funnel|filter)\b/i.test(nameLower)) {
    return makeVectorResult(
      "M 150 150 L 850 150 L 580 520 L 580 850 L 420 750 L 420 520 Z",
      "SEMANTIC_APPROXIMATION",
    );
  }

  // 14. Chevrons & Arrows (Precise Directional Orientation)
  if (
    /\b(arrow-left|chevron-left|left|prev|previous|back|backward)\b/i.test(
      nameLower,
    ) ||
    nameLower.includes("title-left")
  ) {
    // Pointing LEFT: x=650 -> x=300 -> x=650
    return makeVectorResult(
      "M 650 150 L 300 500 L 650 850",
      "SEMANTIC_APPROXIMATION",
    );
  }
  if (
    /\b(arrow-right|chevron-right|right|next|forward)\b/i.test(nameLower) ||
    (nameLower.includes("frame 10") &&
      (nameLower.includes("stroke") || nameLower.includes("vector")))
  ) {
    // Pointing RIGHT: x=350 -> x=700 -> x=350
    return makeVectorResult(
      "M 350 150 L 700 500 L 350 850",
      "SEMANTIC_APPROXIMATION",
    );
  }
  if (/\b(arrow-up|chevron-up|up|top|asc|collapse)\b/i.test(nameLower)) {
    // Pointing UP: y=650 -> y=300 -> y=650
    return makeVectorResult(
      "M 150 650 L 500 300 L 850 650",
      "SEMANTIC_APPROXIMATION",
    );
  }
  if (
    /\b(arrow-down|chevron-down|down|bottom|desc|expand)\b/i.test(nameLower)
  ) {
    // Pointing DOWN: y=350 -> y=700 -> y=350
    return makeVectorResult(
      "M 150 350 L 500 700 L 850 350",
      "SEMANTIC_APPROXIMATION",
    );
  }
  if (/\b(chevron|arrow)\b/i.test(nameLower)) {
    return makeVectorResult(
      wPt > hPt
        ? "M 250 150 L 750 500 L 250 850"
        : "M 350 150 L 700 500 L 350 850",
      "SEMANTIC_APPROXIMATION",
    );
  }

  // 15. Drone / Rotor
  if (/\b(drone|propeller|rotor)\b/i.test(nameLower)) {
    return makeVectorResult(
      "M 500 200 C 665 200 800 335 800 500 C 800 665 665 800 500 800 C 335 800 200 665 200 500 C 200 335 335 200 500 200 Z M 200 200 L 800 800 M 800 200 L 200 800",
      "SEMANTIC_APPROXIMATION",
    );
  }

  // 16. Table / Grid
  if (/\b(table|grid)\b/i.test(nameLower)) {
    return makeVectorResult(
      "M 150 150 L 850 150 L 850 850 L 150 850 Z M 150 450 L 850 450 M 500 150 L 500 850",
      "SEMANTIC_APPROXIMATION",
    );
  }

  // 17. Monitor / Screen
  if (/\b(monitor|screen|display)\b/i.test(nameLower)) {
    return makeVectorResult(
      "M 120 180 L 880 180 L 880 680 L 120 680 Z M 400 680 L 350 840 L 650 840 L 600 680",
      "SEMANTIC_APPROXIMATION",
    );
  }

  // 18. Upload / Download
  if (/\bupload\b/i.test(nameLower)) {
    return makeVectorResult(
      "M 500 200 L 500 680 M 320 380 L 500 200 L 680 380 M 200 780 L 800 780",
      "SEMANTIC_APPROXIMATION",
    );
  }
  if (/\bdownload\b/i.test(nameLower)) {
    return makeVectorResult(
      "M 500 200 L 500 680 M 320 500 L 500 680 L 680 500 M 200 780 L 800 780",
      "SEMANTIC_APPROXIMATION",
    );
  }

  // 19. Box / Container / Package
  if (/\b(box|package)\b/i.test(nameLower)) {
    return makeVectorResult(
      "M 200 250 L 800 250 L 800 850 L 200 850 Z M 500 250 L 500 850 M 200 500 L 800 500",
      "SEMANTIC_APPROXIMATION",
    );
  }

  // 20. Building / Complex
  if (/\b(building|complex)\b/i.test(nameLower)) {
    return makeVectorResult(
      "M 150 880 L 150 350 L 550 350 L 550 880 Z M 550 880 L 550 180 L 850 180 L 850 880 Z M 300 480 L 400 480 M 300 620 L 400 620 M 700 320 L 750 320 M 700 460 L 750 460 M 700 600 L 750 600",
      "SEMANTIC_APPROXIMATION",
    );
  }

  // 21. Clipboard
  if (/\bclipboard\b/i.test(nameLower)) {
    return makeVectorResult(
      "M 220 220 L 780 220 L 780 880 L 220 880 Z M 360 120 L 640 120 L 640 240 L 360 240 Z M 320 420 L 680 420 M 320 580 L 680 580",
      "SEMANTIC_APPROXIMATION",
    );
  }

  // 22. Chart / Graph
  if (/\b(chart|graph|column)\b/i.test(nameLower)) {
    return makeVectorResult(
      "M 150 850 L 850 850 M 260 850 L 260 550 M 460 850 L 460 350 M 660 850 L 660 200",
      "SEMANTIC_APPROXIMATION",
    );
  }

  // --- Geometry-based General Fallbacks ---
  // Horizontal line (height <= 2.5)
  if (hPt <= 2.5 && wPt > 2.5) {
    return makeVectorResult("M 0 500 L 1000 500", "GEOMETRIC_FALLBACK");
  }
  // Vertical line (width <= 2.5)
  if (wPt <= 2.5 && hPt > 2.5) {
    return makeVectorResult("M 500 0 L 500 1000", "GEOMETRIC_FALLBACK");
  }
  // Small dot / bullet (w <= 4.5 and h <= 4.5)
  if (wPt <= 4.5 && hPt <= 4.5) {
    return makeVectorResult(
      "M 500 100 C 720 100 900 280 900 500 C 900 720 720 900 500 900 C 280 900 100 720 100 500 C 100 280 280 100 500 100 Z",
      "GEOMETRIC_FALLBACK",
    );
  }

  // General bounding box outline path fallback
  return makeVectorResult(
    "M 100 100 L 900 100 L 900 900 L 100 900 Z",
    "GEOMETRIC_FALLBACK",
  );
}

// Group approximate rows, then read each row from left to right.
function compareFramePosition(a: FigmaNode, b: FigmaNode): number {
  const boxA = a.absoluteBoundingBox || { x: 0, y: 0 };
  const boxB = b.absoluteBoundingBox || { x: 0, y: 0 };
  const rowA = Math.round(boxA.y / 100);
  const rowB = Math.round(boxB.y / 100);
  return rowA - rowB || boxA.x - boxB.x;
}

export class FigmaCanvasParser {
  private readonly imageOverrides: Record<string, string>;
  private imageMap: Record<string, string> = {};
  private scalePolicy: ScalePolicy;
  private selectedFrameIds?: Set<string>;
  private titleOverride?: string;
  private resources: Record<string, CanvasResource> = {};
  private imageCounter = 0;
  private imageRefMap = new Map<string, string>(); // figmaRef -> resourceId

  constructor(options?: FigmaCanvasParserOptions) {
    this.imageOverrides = options?.imageMap || {};
    this.scalePolicy = options?.scalePolicy || "fit-a4";
    this.selectedFrameIds = options?.selectedFrameIds
      ? new Set(options.selectedFrameIds)
      : undefined;
    this.titleOverride = options?.titleOverride;
  }

  public parse(input: FigmaNode | FigmaFileResponse | any): CanvasDocument {
    this.resources = {};
    this.imageCounter = 0;
    this.imageRefMap.clear();
    this.imageMap = this.imageOverrides;

    if (!input || typeof input !== "object" || Array.isArray(input)) {
      throw new Error(
        "Invalid Figma JSON input: expected a JSON object representing a Figma node, file response, or snapshot.",
      );
    }

    if (
      "imageMap" in input &&
      input.imageMap &&
      typeof input.imageMap === "object"
    ) {
      this.imageMap = { ...input.imageMap, ...this.imageOverrides };
    }

    let roots: FigmaNode[] = [];
    const selected = this.selectedFrameIds;
    const rootIds = new Set<string>();
    const addRoot = (root: FigmaNode, key?: string) => {
      if (!selected) {
        roots.push(root);
        return;
      }
      // Resolve explicit choices before page discovery can combine short
      // sections with their siblings. A selected subtree is already complete.
      const matches: FigmaNode[] = [];
      const visit = (node: FigmaNode) => {
        if (node.visible === false) return;
        if (selected.has(node.id) || (node === root && key !== undefined && selected.has(key))) {
          if (!rootIds.has(node.id)) {
            rootIds.add(node.id);
            matches.push(node);
          }
          return;
        }
        node.children?.forEach(visit);
      };
      visit(root);
      roots.push(...matches.sort(compareFramePosition));
    };

    const notices: string[] = [];
    const warnings: string[] = [];
    if (
      "figmaNode" in input &&
      input.figmaNode &&
      typeof input.figmaNode === "object"
    ) {
      addRoot(input.figmaNode);
    } else if (
      "document" in input &&
      input.document &&
      typeof input.document === "object"
    ) {
      addRoot(input.document);
    } else if (
      "nodes" in input &&
      input.nodes &&
      typeof input.nodes === "object"
    ) {
      // Each entry is an independent selection, not a child of a synthetic
      // canvas. Preserve response order even when canvas coordinates overlap.
      let invalid = 0;
      for (const [key, entry] of Object.entries((input as FigmaNodesResponse).nodes)) {
        if (!entry || typeof entry !== "object") {
          invalid++;
          continue;
        }
        const node = "document" in entry ? entry.document : entry;
        if (!node || typeof node !== "object" || (!node.type && !Array.isArray(node.children))) {
          invalid++;
          continue;
        }
        addRoot(node, key);
      }
      // A nodes response can also include a separate copy of a descendant.
      // Resolve overlaps after collecting all entries so a later parent wins
      // without moving it ahead of unrelated choices.
      if (selected && roots.length > 1) {
        const excludeChild = (child: FigmaNode) => {
          rootIds.delete(child.id);
          child.children?.forEach(excludeChild);
        };
        for (const root of roots) root.children?.forEach(excludeChild);
        roots = roots.filter(root => rootIds.has(root.id));
      }
      if (invalid) warnings.push(`Skipped ${invalid} invalid Figma nodes.`);
    } else {
      addRoot(input as FigmaNode);
    }

    if (!roots.length && selected) {
      throw new Error("No selected Figma nodes found in the response.");
    }
    const rootNode = roots[0];
    if (
      !rootNode ||
      typeof rootNode !== "object" ||
      (!rootNode.type && !Array.isArray(rootNode.children))
    ) {
      throw new Error(
        "Invalid Figma JSON structure: missing valid root Figma node ('type' or 'children').",
      );
    }

    const documentName =
      this.titleOverride ||
      (input.metadata?.fileName ? String(input.metadata.fileName) : "") ||
      ("name" in input && input.name ? String(input.name) : "") ||
      (rootNode.name ? String(rootNode.name) : "Figma Document");

    const pages: CanvasPage[] = [];
    for (const root of roots) {
      const frames = this.discoverPageFrames(root);
      if (!frames.length) {
        warnings.push("No candidate page frames found. Using root as single page.");
        frames.push(root);
      }
      for (const frame of frames) {
        pages.push(this.parsePageFrame(frame, pages.length + 1, notices, warnings));
      }
    }

    const primaryWidthPt = pages.length > 0 ? pages[0].bounds.width : 595.28;
    const primaryHeightPt = pages.length > 0 ? pages[0].bounds.height : 841.89;
    const isLandscape = primaryWidthPt > primaryHeightPt;
    const isA4 =
      Math.abs(primaryWidthPt * primaryHeightPt - 595.28 * 841.89) < 200;
    const pageSizeName = isA4 ? "A4" : "Custom";

    return {
      title: documentName,
      pageSize: {
        name: pageSizeName,
        widthPt: Number(primaryWidthPt.toFixed(2)),
        heightPt: Number(primaryHeightPt.toFixed(2)),
        orientation: isLandscape ? "landscape" : "portrait",
        unit: "pt",
      },
      marginsPt: {
        top: 0,
        right: 0,
        bottom: 0,
        left: 0,
      },
      pages,
      resources: this.resources,
      diagnostics: {
        notices,
        warnings,
      },
    };
  }

  /**
   * Discovers top-level frames that qualify as document pages (e.g. A4 frames).
   */
  private discoverPageFrames(root: FigmaNode): FigmaNode[] {
    const candidateFrames: FigmaNode[] = [];

    const visitCanvasOrDoc = (node: FigmaNode) => {
      if (!node.children) return;

      if (node.type === "CANVAS") {
        const visChildren = node.children.filter((c) => c.visible !== false);
        const frameChildren = visChildren.filter(
          (c) =>
            c.type === "FRAME" || c.type === "COMPONENT" || c.type === "GROUP",
        );
        const leafChildren = visChildren.filter(
          (c) =>
            c.type === "TEXT" ||
            c.type === "LINE" ||
            c.type === "RECTANGLE" ||
            c.type === "VECTOR" ||
            c.type === "ELLIPSE",
        );
        const allFramesAreShortSections =
          frameChildren.length >= 1 &&
          frameChildren.every(
            (f) =>
              (f.absoluteBoundingBox?.height || 0) > 0 &&
              (f.absoluteBoundingBox?.height || 0) < 500,
          );
        const hasMixedLeafAndFrames =
          leafChildren.length > 0 && frameChildren.length > 0;

        if (
          allFramesAreShortSections &&
          (hasMixedLeafAndFrames || frameChildren.length >= 2)
        ) {
          let minX = Infinity;
          let minY = Infinity;
          let maxX = -Infinity;
          let maxY = -Infinity;
          for (const c of visChildren) {
            const b = c.absoluteBoundingBox;
            if (b) {
              if (b.x < minX) minX = b.x;
              if (b.y < minY) minY = b.y;
              if (b.x + b.width > maxX) maxX = b.x + b.width;
              if (b.y + b.height > maxY) maxY = b.y + b.height;
            }
          }
          if (!isFinite(minX)) {
            minX = 0;
            minY = 0;
            maxX = 794;
            maxY = 1123;
          }
          const spanW = Math.max(794, maxX - minX);
          const spanH = Math.max(
            maxY - minY + 48,
            Math.round(spanW * (841.89 / 595.28)),
          );
          candidateFrames.push({
            ...node,
            type: "FRAME",
            absoluteBoundingBox: {
              x: minX,
              y: minY,
              width: spanW,
              height: spanH,
            },
            children: visChildren,
          });
          return;
        }
      }

      for (const child of node.children) {
        if (child.visible === false) continue;

        if (child.type === "CANVAS") {
          visitCanvasOrDoc(child);
          continue;
        }

        // Check if child is a frame or component
        if (
          child.type === "FRAME" ||
          child.type === "COMPONENT" ||
          child.type === "GROUP"
        ) {
          // If it is a GROUP, filter out non-screen guide/measurement plugin containers
          if (child.type === "GROUP") {
            const name = (child.name || "").trim().toLowerCase();
            const hasGuideChildren =
              Array.isArray(child.children) &&
              child.children.some(
                (c) =>
                  c.name &&
                  (c.name.includes("INNER_PADDING") ||
                    c.name.includes("OUTER_SPACING") ||
                    c.name.includes("REDLINE") ||
                    c.name.includes("DIMENSION") ||
                    c.name.includes("GUIDE_LINE")),
              );

            // Avoid false positives: "container" alone is commonly used for legitimate UI groups (e.g. "Main Container").
            // Only filter if it has the measurement ruler emoji "📏", explicit "redline"/"measurement" keywords,
            // or structural proof of guide/padding children.
            const isMeasurementGuide =
              name.includes("📏") ||
              name.includes("redline") ||
              name.includes("measurement") ||
              (name.includes("container") && hasGuideChildren) ||
              hasGuideChildren;

            if (isMeasurementGuide) {
              continue;
            }
          }
          candidateFrames.push(child);
        }
      }
    };

    if (root.type === "DOCUMENT" || root.type === "CANVAS") {
      visitCanvasOrDoc(root);
    } else {
      candidateFrames.push(root);
    }

    return candidateFrames.sort(compareFramePosition);
  }

  /**
   * Synthesizes deterministic absoluteBoundingBox coordinates for child nodes inside
   * Auto-Layout frames (layoutMode: VERTICAL | HORIZONTAL) when absoluteBoundingBox is omitted.
   */
  private synthesizeMissingChildBounds(
    parent: FigmaNode,
    parentBox: FigmaBoundingBox,
  ): FigmaNode {
    const children = parent.children;
    if (!children?.length) return parent;

    // Copy only the path to synthesized boxes. The input may be frozen or
    // shared by another export at a different width.
    let updated: FigmaNode[] | undefined;
    const place = (index: number, box: FigmaBoundingBox) => {
      const child = children[index];
      const placed = this.synthesizeMissingChildBounds(
        child.absoluteBoundingBox ? child : { ...child, absoluteBoundingBox: box }, box,
      );
      if (placed !== child) (updated ??= children.slice())[index] = placed;
    };

    const {
      paddingLeft: pl = 0, paddingRight: pr = 0,
      paddingTop: pt = 0, paddingBottom: pb = 0,
      itemSpacing: gap = 12, layoutMode = "VERTICAL",
      primaryAxisAlignItems: primaryAlign = "MIN",
      counterAxisAlignItems: counterAlign = "MIN",
    } = parent;

    const innerX = parentBox.x + pl;
    const innerY = parentBox.y + pt;
    const innerW = Math.max(20, parentBox.width - pl - pr);
    const innerH = Math.max(16, parentBox.height - pt - pb);

    const visChildren = children.filter((c) => c.visible !== false);
    if (visChildren.length === 0) return parent;

    if (layoutMode === "HORIZONTAL") {
      // A fixed sibling bounds the run of missing columns on either side.
      // Use only that interval, including the gap before the fixed sibling.
      let cursorX = innerX;
      const pending: number[] = [];
      const fillUntil = (right: number) => {
        if (!pending.length) return;
        const width = Math.max(1, (right - cursorX - gap * (pending.length - 1)) / pending.length);
        for (const index of pending) {
          place(index, { x: cursorX, y: innerY, width, height: innerH });
          cursorX += width + gap;
        }
        pending.length = 0;
      };
      for (const [index, child] of children.entries()) {
        if (child.visible === false) continue;
        const fixed = child.absoluteBoundingBox;
        if (!fixed) {
          pending.push(index);
          continue;
        }
        fillUntil(fixed.x - gap);
        place(index, fixed);
        cursorX = Math.max(cursorX, fixed.x + fixed.width + gap);
      }
      fillUntil(innerX + innerW);
    } else {
      const vertical = layoutMode === "VERTICAL";
      const spacing = vertical && primaryAlign === "SPACE_BETWEEN" ? 0 : gap;
      const stack: { index: number; box: FigmaBoundingBox }[] = [];
      let cursorY = innerY;
      for (const [index, child] of children.entries()) {
        if (child.visible === false) continue;
        let cb = child.absoluteBoundingBox;
        if (!cb) {
          let cw = innerW;
          let ch = 32;

          if (child.type === "TEXT") {
            const fs = child.style?.fontSize || 12;
            const lh = child.style?.lineHeightPx || Math.round(fs * 1.4);
            const chars = child.characters || "";
            const explicitLines = chars.split(/\r\n|\r|\n/);
            const totalLines = explicitLines.reduce((sum, line) => {
              if (line.length === 0) return sum + 1;
              let lineW = 0;
              for (let i = 0; i < line.length; i++) {
                const code = line.charCodeAt(i);
                if (
                  (code >= 0x1100 && code <= 0x11ff) ||
                  (code >= 0x3130 && code <= 0x318f) ||
                  (code >= 0xac00 && code <= 0xd7a3) ||
                  (code >= 0x4e00 && code <= 0x9fff) ||
                  (code >= 0xff00 && code <= 0xffef)
                ) {
                  lineW += fs * 1.0;
                } else {
                  lineW += fs * 0.55;
                }
              }
              return sum + Math.max(1, Math.ceil(lineW / innerW));
            }, 0);
            cw = innerW;
            ch = Math.max(lh + 4, totalLines * lh + 4);
          } else if (
            child.type === "FRAME" ||
            child.type === "COMPONENT" ||
            child.type === "GROUP"
          ) {
            const cpl = (child as any).paddingLeft || 0;
            const cpr = (child as any).paddingRight || 0;
            const cpt = (child as any).paddingTop || 0;
            const cpb = (child as any).paddingBottom || 0;
            if (
              (child as any).primaryAxisSizingMode === "AUTO" &&
              child.children &&
              child.children.length === 1 &&
              child.children[0].type === "TEXT"
            ) {
              const tNode = child.children[0];
              const fs = tNode.style?.fontSize || 12;
              const lh = tNode.style?.lineHeightPx || Math.round(fs * 1.35);
              const tLen = (tNode.characters || "").length;
              cw = Math.min(
                innerW,
                Math.max(60, Math.round(tLen * fs * 0.8 + cpl + cpr + 12)),
              );
              ch = lh + cpt + cpb + 4;
            } else {
              cw = innerW;
              ch = Math.max(
                48,
                Math.min(200, innerH - Math.max(0, cursorY - innerY)),
              );
            }
          }

          if (vertical && child.layoutSizingVertical === "FIXED" && child.size &&
              Number.isFinite(child.size.y) && child.size.y > 0) ch = child.size.y;

          let childX = innerX;
          if (counterAlign === "CENTER") {
            childX = innerX + Math.max(0, (innerW - cw) / 2);
          } else if (counterAlign === "MAX") {
            childX = innerX + Math.max(0, innerW - cw);
          }

          cb = {
            x: childX,
            y: cursorY,
            width: cw,
            height: ch,
          };
        }
        cursorY = Math.max(cursorY, cb.y + cb.height + spacing);
        if (vertical) stack.push({ index, box: cb });
        else place(index, cb);
      }
      if (stack.length) {
        const rows = layoutAxis(stack.map(({ index, box }) => {
          const child = children[index];
          return {
            start: child.absoluteBoundingBox?.y, size: box.height,
            fill: !child.absoluteBoundingBox && (child.layoutSizingVertical === "FILL" ||
              (child.layoutSizingVertical === undefined && child.layoutGrow === 1)),
          };
        }), innerY, innerH, gap, primaryAlign);
        stack.forEach(({ index, box }, i) => {
          place(index, { ...box, y: rows[i].start, height: rows[i].size });
        });
      }
    }
    return updated ? { ...parent, children: updated } : parent;
  }

  /**
   * Parses a single top-level frame into a CanvasPage.
   */
  private parsePageFrame(
    frame: FigmaNode,
    pageNumber: number,
    notices: string[],
    warnings: string[],
  ): CanvasPage {
    let frameBox = frame.absoluteBoundingBox || {
      x: 0,
      y: 0,
      width: 794,
      height: 1123,
    };
    if (frame.type === "LINE" && (!frameBox.width || !frameBox.height)) {
      // Centre a zero-area segment on a strip as thick as its stroke.
      // Keep the segment endpoints, including direction, on the original node.
      const { width, height } = lineDimensions(frameBox.width, frameBox.height, frame.rotation);
      const thickness = Math.max(1, frame.strokeWeight ?? 1);
      frameBox = {
        x: frameBox.x - (width ? 0 : thickness / 2),
        y: frameBox.y - (height ? 0 : thickness / 2),
        width: width || thickness, height: height || thickness,
      };
    }
    const frameClips = frame.clipsContent !== false;

    // Synthesize bounds for Auto-Layout child nodes that omit explicit absoluteBoundingBox
    frame = this.synthesizeMissingChildBounds(frame, frameBox);

    const resolved = resolveScale(
      frameBox.width,
      frameBox.height,
      this.scalePolicy,
    );
    const { scaleX, scaleY, targetWidthPt, targetHeightPt } = resolved;

    // A selected drawing is itself the content. Only its enclosing page
    // should be neutral, otherwise text ink also becomes the paper colour.
    const source = frame;
    const table = source.children?.length && ["FRAME", "COMPONENT", "INSTANCE", "GROUP", "TABLE"].includes(source.type)
      ? detectSemanticTable(source, scaleX, scaleY, frameBox) : undefined;
    const drawing = ["TEXT", "LINE", "RECTANGLE", "ELLIPSE", "VECTOR", "STAR", "POLYGON", "BOOLEAN_OPERATION", "IMAGE"].includes(source.type);
    const image = source.fills?.some(fill => fill.type === "IMAGE" && fill.visible !== false && fill.imageRef);
    if (drawing || image || (table?.isTable && table.confidence === "HIGH")) {
      frame = {
        id: source.id, name: source.name, type: "FRAME", absoluteBoundingBox: frameBox,
        children: [source.absoluteBoundingBox ? source : { ...source, absoluteBoundingBox: frameBox }],
      };
    }

    // Check background color
    let backgroundColor: string | undefined;
    const rawBg = (frame as any).backgroundColor;
    if (rawBg) {
      backgroundColor = figmaColorToHex(rawBg);
    } else if (frame.fills && frame.fills.length > 0) {
      const solid = frame.fills.find(
        (f) => f.type === "SOLID" && f.visible !== false,
      );
      if (solid && solid.color) {
        backgroundColor = figmaColorToHex(solid.color);
      }
    }

    const elements: CanvasElement[] = [];
    let currentZIndex = 1;
    const consumedNodeIds = new Set<string>();

    // Helper to compute intersection of two clipping bounds (Phase 46.1)
    const intersectBounds = (
      a?: CanvasBounds,
      b?: CanvasBounds,
    ): CanvasBounds | undefined => {
      if (!a) return b;
      if (!b) return a;
      const x = Math.max(a.x, b.x);
      const y = Math.max(a.y, b.y);
      const right = Math.min(a.x + a.width, b.x + b.width);
      const bottom = Math.min(a.y + a.height, b.y + b.height);
      if (right <= x || bottom <= y) {
        return { x, y, width: 0, height: 0 };
      }
      return { x, y, width: right - x, height: bottom - y };
    };

    const pageClipBounds: CanvasBounds = {
      x: 0,
      y: 0,
      width: targetWidthPt,
      height: targetHeightPt,
    };
    const rootClip = frameClips ? pageClipBounds : undefined;

    // Helper to recursively process children with cascading opacity and clip propagation (Phase 46.1)
    const processChildren = (
      node: FigmaNode,
      parentOpacity: number = 1.0,
      activeClip?: CanvasBounds,
    ) => {
      if (!node.children) return;

      for (const child of node.children) {
        if (child.visible === false) continue;
        if (consumedNodeIds.has(child.id)) continue;

        const childRawOpacity =
          typeof child.opacity === "number" ? child.opacity : 1.0;
        const effectiveOpacity = Math.max(
          0,
          Math.min(1.0, parentOpacity * childRawOpacity),
        );
        const finalElemOpacity =
          effectiveOpacity < 1.0
            ? effectiveOpacity
            : child.opacity !== undefined
              ? child.opacity
              : undefined;

        const childBox = child.absoluteBoundingBox;
        if (!childBox) {
          // If no absolute bounding box, still process children if any
          processChildren(child, effectiveOpacity, activeClip);
          continue;
        }

        // Relative coordinate to page frame (unscaled and unclipped exact geometry)
        const relX = childBox.x - frameBox.x;
        const relY = childBox.y - frameBox.y;

        const origXPt = relX * scaleX;
        const origYPt = relY * scaleY;
        const origWPt = childBox.width * scaleX;
        const origHPt = childBox.height * scaleY;
        const origBounds: CanvasBounds = {
          x: origXPt,
          y: origYPt,
          width: origWPt,
          height: origHPt,
        };

        // Determine if this child container imposes clipping on its own descendants
        const childClips = child.clipsContent === true;
        const childClipBounds = childClips
          ? intersectBounds(activeClip, origBounds)
          : activeClip;

        // Zero-area and rotated line boxes can touch the boundary even
        // when the segment lies inside it. clipLine checks the endpoints.
        const isCompletelyOutside =
          activeClip !== undefined &&
          (activeClip.width <= 0 ||
            activeClip.height <= 0 ||
            (child.type !== "LINE" &&
              (origXPt + origWPt <= activeClip.x ||
                origYPt + origHPt <= activeClip.y ||
                origXPt >= activeClip.x + activeClip.width ||
                origYPt >= activeClip.y + activeClip.height)));

        if (isCompletelyOutside) {
          // If child container has clipsContent !== true (clipsContent: false or omitted),
          // its children could extend back into activeClip! Descend into children without emitting parent.
          if (child.children && child.children.length > 0 && !childClips) {
            processChildren(child, effectiveOpacity, childClipBounds);
          }
          continue;
        }

        // Check if shape partially extends outside clipping boundary
        const isPartiallyClipped =
          activeClip !== undefined &&
          (origXPt < activeClip.x ||
            origYPt < activeClip.y ||
            origXPt + origWPt > activeClip.x + activeClip.width ||
            origYPt + origHPt > activeClip.y + activeClip.height);

        let xPt = origXPt;
        let yPt = origYPt;
        let wPt = origWPt;
        let hPt = origHPt;

        if (isPartiallyClipped && activeClip) {
          if (
            child.type === "ELLIPSE" ||
            child.type === "RECTANGLE" ||
            child.type === "FRAME" ||
            child.type === "VECTOR" ||
            child.type === "INSTANCE" ||
            child.type === "IMAGE"
          ) {
            if (xPt < activeClip.x) {
              wPt = Math.max(1, wPt + (xPt - activeClip.x));
              xPt = activeClip.x;
            }
            if (yPt < activeClip.y) {
              hPt = Math.max(1, hPt + (yPt - activeClip.y));
              yPt = activeClip.y;
            }
            if (xPt + wPt > activeClip.x + activeClip.width) {
              wPt = Math.max(1, activeClip.x + activeClip.width - xPt);
            }
            if (yPt + hPt > activeClip.y + activeClip.height) {
              hPt = Math.max(1, activeClip.y + activeClip.height - yPt);
            }
          }
        }

        // Helper to push element while preserving exact original geometry & clip bounds (Phase 46.1)
        const pushElement = (elem: CanvasElement) => {
          if (elem.rotation && !elem.rotationUnit) {
            const angle = elem.rotation;
            elem.rotation = Math.abs(angle) <= Math.PI * 2 + 0.01 ? -angle * 180 / Math.PI : angle;
            elem.rotationUnit = "deg";
            // The absolute box encloses the rotated shape. Figma's local size is unrotated.
            if (child.size && child.size.x > 0 && child.size.y > 0 && !isPartiallyClipped &&
                (elem.type === "card" || elem.type === "oval" || elem.type === "image")) {
              const width = child.size.x * scaleX, height = child.size.y * scaleY;
              elem.bounds = {
                x: origXPt + (origWPt - width) / 2, y: origYPt + (origHPt - height) / 2, width, height,
              };
            }
          }
          if (!elem.originalBounds) {
            elem.originalBounds = origBounds;
          }
          if (isPartiallyClipped && activeClip && !elem.clipBounds) {
            elem.clipBounds = activeClip;
          }
          elements.push(elem);
        };

        // Diagnostic: clipsContent check
        if (child.clipsContent) {
          notices.push(
            `Page ${pageNumber}, node ${child.name || child.id} has clipsContent=true.`,
          );
        }

        const emitContainerPaint = (forTable = false) => {
          const style = this.extractStyle(child, scaleX);
          const hasFill = !!style.fillColor && (!forTable || style.fillOpacity !== 0);
          const hasStroke = !!style.strokeColor && (style.strokeWidth ?? 0) > 0;
          const sides = style.borderSides;
          const partial = hasStroke && sides && (!sides.top || !sides.right || !sides.bottom || !sides.left);
          const id = forTable ? child.id + "_background" : child.id;
          const bounds = { x: xPt, y: yPt, width: wPt, height: hPt };
          const metadata = {
            sourceNodeId: forTable ? undefined : child.id,
            sourceNodeType: child.type, geometryProvenance: "PRIMITIVE_SHAPE" as const, opacity: finalElemOpacity,
          };
          if (hasFill || (hasStroke && !partial)) {
            const paint = { ...style };
            if (partial) {
              delete paint.strokeColor;
              delete paint.strokeWidth;
              delete paint.borderSides;
            }
            pushElement({ ...metadata, id, name: child.name, type: "card", bounds,
              zIndex: currentZIndex++, rotation: child.rotation, style: paint });
          }
          if (!partial || !sides) return;
          const edges = [
            ["bottom", "b", xPt, yPt + hPt, wPt, 1],
            ["top", "t", xPt, yPt, wPt, 1],
            ["left", "l", xPt, yPt, 1, hPt],
            ["right", "r", xPt + wPt, yPt, 1, hPt],
          ] as const;
          for (const [side, suffix, x, y, width, height] of edges) {
            const weight = sides[side] ?? 0;
            if (weight <= 0) continue;
            pushElement({ ...metadata, id: id + "_" + suffix, name: (child.name || "border") + "_" + side,
              type: "line", bounds: { x, y, width, height }, zIndex: currentZIndex++, rotation: 0,
              style: { strokeColor: style.strokeColor, strokeWidth: weight, strokeDashed: style.strokeDashed } });
          }
        };

        // Check for semantic data table container (Phase 43 Universal Table Detection)
        if (
          child.type === "FRAME" ||
          child.type === "COMPONENT" ||
          child.type === "INSTANCE" ||
          child.type === "GROUP" ||
          child.type === "TABLE"
        ) {
          const tableDetection = child === source && table ? table : detectSemanticTable(child, scaleX, scaleY, frameBox);
          if (
            tableDetection.isTable &&
            tableDetection.confidence === "HIGH" &&
            tableDetection.tableData &&
            tableDetection.bounds
          ) {
            for (const id of tableDetection.consumedNodeIds) {
              consumedNodeIds.add(id);
            }
            emitContainerPaint(true);
            pushElement({
              id: child.id,
              name: child.name || "Table",
              type: "table",
              bounds: tableDetection.bounds,
              zIndex: currentZIndex++,
              opacity: finalElemOpacity,
              style: {},
              tableData: tableDetection.tableData,
              sourceNodeId: child.id,
              sourceNodeType: child.type,
              geometryProvenance: "PRIMITIVE_SHAPE",
            });
            continue;
          }
        }

        // Check if node is an image fill
        const imageFill = child.fills?.find(
          (f) => f.type === "IMAGE" && f.visible !== false && f.imageRef,
        );

        if (imageFill && imageFill.imageRef) {
          const resId = this.resolveImageResource(imageFill.imageRef);
          const scaleModeRaw = (imageFill as any).scaleMode as
            | "FILL"
            | "FIT"
            | "CROP"
            | "TILE"
            | undefined;
          const imageScaleMode = scaleModeRaw || "FILL";
          let imageCrop:
            | { top: number; bottom: number; left: number; right: number }
            | undefined;

          const transform = (imageFill as any).imageTransform as
            | [[number, number, number], [number, number, number]]
            | undefined;
          let affineAnalysis:
            | ReturnType<typeof analyzeFigmaImageTransform>
            | undefined;
          if (transform) {
            affineAnalysis = analyzeFigmaImageTransform(transform);
            if (affineAnalysis.crop) {
              imageCrop = affineAnalysis.crop;
            }
          }

          const elemRotation =
            affineAnalysis?.rotationDegrees ?? (child as any).rotation;

          pushElement({
            id: child.id,
            name: child.name,
            type: "image",
            bounds: { x: xPt, y: yPt, width: wPt, height: hPt },
            zIndex: currentZIndex++,
            rotation: elemRotation,
            ...(affineAnalysis?.rotationDegrees !== undefined && { rotationUnit: "deg" as const }),
            opacity: finalElemOpacity,
            style: this.extractStyle(child, scaleX),
            imageRef: resId,
            imageScaleMode,
            imageCrop,
            sourceNodeId: child.id,
            sourceNodeType: child.type,
            geometryProvenance: "PRIMITIVE_SHAPE",
          });

          // If this node is a container with children (e.g. frame with image background and text overlays),
          // recurse into its children so overlay elements are not omitted
          if (
            child.children &&
            Array.isArray(child.children) &&
            child.children.length > 0
          ) {
            processChildren(child, effectiveOpacity, childClipBounds);
          }
        } else if (child.type === "TEXT") {
          const textRuns = figmaTextRuns(child, scaleX);
          const style = this.extractStyle(child, scaleX);
          const align = this.extractTextAlign(child);

          let verticalAlign: "top" | "center" | "bottom" | undefined;
          const vAlignRaw =
            child.style?.textAlignVertical || (child as any).textAlignVertical;
          if (vAlignRaw === "CENTER") {
            verticalAlign = "center";
          } else if (vAlignRaw === "BOTTOM") {
            verticalAlign = "bottom";
          } else if (vAlignRaw === "TOP") {
            verticalAlign = "top";
          }

          let isCenteredInParent = false;
          let textYPt = yPt;
          let textHPt = hPt;
          const parentBox = node.absoluteBoundingBox;

          // Check if text is vertically centered in parent container (badge, button, table cell, row)
          if (
            node.id !== frame.id &&
            parentBox &&
            childBox &&
            parentBox.height < 600 &&
            parentBox.height > childBox.height + 2
          ) {
            const topGap = childBox.y - parentBox.y;
            const bottomGap =
              parentBox.y + parentBox.height - (childBox.y + childBox.height);
            const isSymmetric = Math.abs(topGap - bottomGap) <= 2.5;

            // Only consider centered if parent is NOT a vertical stack of multiple children
            const isVerticalStack =
              (node as any).layoutMode === "VERTICAL" &&
              node.children &&
              node.children.length > 1;

            if (isSymmetric && !isVerticalStack) {
              isCenteredInParent = true;
              verticalAlign = "center";
              const parentRelY = parentBox.y - frameBox.y;
              textYPt = parentRelY * scaleY;
              textHPt = parentBox.height * scaleY;
            }
          }

          // For Figma TEXT nodes, 'fills' represents character font colors (stored in textRuns),
          // NOT a container background fill. Remove fillColor so the text box has a transparent background.
          delete style.fillColor;
          delete style.fillOpacity;
          delete style.gradient;

          const padTop = ((child as any).paddingTop || 0) * scaleY;
          const padRight = ((child as any).paddingRight || 0) * scaleX;
          const padBottom = ((child as any).paddingBottom || 0) * scaleY;
          const padLeft = ((child as any).paddingLeft || 0) * scaleX;
          const innerPaddingPt =
            padTop > 0 || padRight > 0 || padBottom > 0 || padLeft > 0
              ? {
                  top: padTop,
                  right: padRight,
                  bottom: padBottom,
                  left: padLeft,
                }
              : undefined;

          const rawTar = child.style?.textAutoResize || child.textAutoResize;
          const textAutoResize:
            | "NONE"
            | "HEIGHT"
            | "WIDTH_AND_HEIGHT"
            | "TRUNCATE"
            | undefined =
            rawTar === "HEIGHT" ||
            rawTar === "WIDTH_AND_HEIGHT" ||
            rawTar === "NONE" ||
            rawTar === "TRUNCATE"
              ? rawTar
              : undefined;

          pushElement({
            id: child.id,
            name: child.name,
            type: "text",
            bounds: { x: xPt, y: textYPt, width: wPt, height: textHPt },
            // A label that fits now may need extra width for font substitution in Word.
            clipBounds: activeClip,
            zIndex: currentZIndex++,
            rotation: (child as any).rotation,
            opacity: finalElemOpacity,
            style,
            textRuns,
            paragraphAlign: align,
            verticalAlign,
            innerPaddingPt,
            textAutoResize,
            contentHeightPt: isCenteredInParent ? hPt : undefined,
            sourceNodeId: child.id,
            sourceNodeType: child.type,
            geometryProvenance: "PRIMITIVE_SHAPE",
          });
        } else if (child.type === "LINE") {
          // The absolute box already includes rotation. Only use the angle to select corners.
          const { width: lineW, height: lineH, angle } = lineDimensions(origWPt, origHPt, child.rotation);
          const reverseX = Math.cos(angle) < -1e-8, reverseY = Math.sin(angle) < -1e-8;
          const geometry = clipLine(
            origXPt + (reverseX ? lineW : 0), origYPt + (reverseY ? lineH : 0),
            origXPt + (reverseX ? 0 : lineW), origYPt + (reverseY ? 0 : lineH), activeClip,
          );
          if (!geometry) continue;
          pushElement({
            id: child.id,
            name: child.name,
            type: "line",
            ...geometry,
            zIndex: currentZIndex++,
            opacity: finalElemOpacity,
            style: this.extractStyle(child, scaleX),
            sourceNodeId: child.id,
            sourceNodeType: child.type,
            geometryProvenance: "PRIMITIVE_SHAPE",
          });
        } else if (child.type === "ELLIPSE") {
          const style = this.extractStyle(child, scaleX);
          const hasFill = !!style.fillColor;
          const hasStroke = !!style.strokeColor && (style.strokeWidth || 0) > 0;
          if (hasFill || hasStroke) {
            const arcData = (child as any).arcData as
              | {
                  startingAngle?: number;
                  endingAngle?: number;
                  innerRadius?: number;
                }
              | undefined;
            const innerRadius = arcData?.innerRadius ?? 0;
            const startAngle = arcData?.startingAngle ?? 0;
            const endAngle = arcData?.endingAngle ?? Math.PI * 2;
            const sweepDelta = endAngle - startAngle;
            const isPartialArc =
              arcData !== undefined &&
              Math.abs(Math.abs(sweepDelta) - Math.PI * 2) > 0.01;
            const isDonutOrSector = innerRadius > 0.001 || isPartialArc;

            if (isDonutOrSector && Math.abs(sweepDelta) > 1e-4) {
              const rawPath = this.buildEllipseArcSvgPath(
                startAngle,
                endAngle,
                innerRadius,
              );
              const parsed = SvgPath.parse(rawPath);
              const unitBounds = {
                minX: 0,
                minY: 0,
                maxX: 1000,
                maxY: 1000,
                width: 1000,
                height: 1000,
              };
              const vmlPath = parsed.toVmlPath(1000, 1000, unitBounds);
              const wHwpu = Math.max(10, Math.round(wPt * 100));
              const hHwpu = Math.max(10, Math.round(hPt * 100));
              const vectorSubpaths = parsed.toHwpxSubpathsWithClosed(
                wHwpu,
                hHwpu,
                6,
                unitBounds,
              );
              const vectorPoints = vectorSubpaths.flatMap((s) => s.points);

              pushElement({
                id: child.id,
                name: child.name,
                type: "vector",
                bounds: { x: xPt, y: yPt, width: wPt, height: hPt },
                zIndex: currentZIndex++,
                rotation: (child as any).rotation,
                opacity: finalElemOpacity,
                style,
                vectorPath: vmlPath,
                rawSvgPath: rawPath,
                vectorPoints,
                vectorSubpaths,
                sourceNodeId: child.id,
                sourceNodeType: child.type,
                geometryProvenance: "PRIMITIVE_SHAPE",
              });
            } else {
              pushElement({
                id: child.id,
                name: child.name,
                type: "oval",
                bounds: { x: xPt, y: yPt, width: wPt, height: hPt },
                zIndex: currentZIndex++,
                rotation: (child as any).rotation,
                opacity: finalElemOpacity,
                style,
                sourceNodeId: child.id,
                sourceNodeType: child.type,
                geometryProvenance: "PRIMITIVE_SHAPE",
              });
            }
          }
          processChildren(child, effectiveOpacity, childClipBounds);
        } else if (
          child.type === "VECTOR" ||
          child.type === "STAR" ||
          child.type === "POLYGON" ||
          child.type === "BOOLEAN_OPERATION"
        ) {
          const style = this.extractStyle(child, scaleX);
          const hasFill = !!style.fillColor;
          const hasStroke = !!style.strokeColor && (style.strokeWidth || 0) > 0;

          if (hasFill || hasStroke) {
            const parentName = node.name || "";
            const nodeName = child.name || "";
            let rawPath = "";
            let rawStrokePath = "";
            let provenance: GeometryProvenance = "UNRESOLVED";

            // Multi-path extraction across all geometries (F-01 Fill & Stroke Preservation & Fill Rule)
            const fillGeom = Array.isArray((child as any).fillGeometry)
              ? (child as any).fillGeometry
              : [];
            const strokeGeom = Array.isArray((child as any).strokeGeometry)
              ? (child as any).strokeGeometry
              : [];
            const vpGeom = Array.isArray((child as any).vectorPaths)
              ? (child as any).vectorPaths
              : [];

            const fillPaths = fillGeom.map((g: any) => g?.path).filter(Boolean);
            const strokePaths = strokeGeom
              .map((g: any) => g?.path)
              .filter(Boolean);
            const vpPaths = vpGeom
              .map((vp: any) => vp?.data || vp?.path)
              .filter(Boolean);

            let fillRule: "nonzero" | "evenodd" | undefined = undefined;
            if (fillGeom.length > 0 && fillGeom[0]?.windingRule) {
              fillRule =
                fillGeom[0].windingRule.toUpperCase() === "EVENODD"
                  ? "evenodd"
                  : "nonzero";
            }

            if (fillPaths.length > 0 && strokePaths.length > 0) {
              rawPath = fillPaths.join(" ");
              rawStrokePath = strokePaths.join(" ");
              provenance = "SOURCE_GEOMETRY";
            } else if (fillPaths.length > 0) {
              rawPath = fillPaths.join(" ");
              provenance = "SOURCE_GEOMETRY";
            } else if (strokePaths.length > 0) {
              rawStrokePath = strokePaths.join(" ");
              rawPath = rawStrokePath;
              provenance = "SOURCE_GEOMETRY";
            } else if (vpPaths.length > 0) {
              rawPath = vpPaths.join(" ");
              provenance = "SOURCE_GEOMETRY";
            } else if (child.type === "STAR") {
              rawPath =
                "M 500 0 L 618 353 L 990 353 L 689 572 L 804 925 L 500 706 L 196 925 L 311 572 L 10 353 L 382 353 Z";
              provenance = "LOCALLY_RECOVERED_GEOMETRY";
            } else if (child.type === "POLYGON") {
              rawPath = "M 500 0 L 1000 866 L 0 866 Z";
              provenance = "LOCALLY_RECOVERED_GEOMETRY";
            } else {
              // Sibling context from parent node (A-04 Multi-child Deconfliction)
              const vectorSiblings = (node.children || []).filter(
                (c: any) =>
                  c &&
                  (c.type === "VECTOR" ||
                    c.type === "STAR" ||
                    c.type === "POLYGON" ||
                    c.type === "BOOLEAN_OPERATION"),
              );
              const siblingIndex = vectorSiblings.findIndex(
                (c: any) => c?.id === child.id,
              );
              const synth = synthesizeVectorIconPath(
                parentName,
                nodeName,
                origWPt,
                origHPt,
                hasFill,
                hasStroke,
                {
                  siblingIndex: siblingIndex >= 0 ? siblingIndex : 0,
                  totalVectorSiblings: vectorSiblings.length,
                },
              );
              rawPath = synth.path;
              provenance = synth.provenance;
            }

            let vmlPath = "";
            let strokeVmlPath = "";
            let vectorPoints: { x: number; y: number }[] | undefined;
            let vectorSubpaths:
              | { points: { x: number; y: number }[]; closed: boolean }[]
              | undefined;

            if (rawPath) {
              const parsed = SvgPath.parse(rawPath);
              vmlPath = parsed.toVmlPath(1000, 1000);
              const wHwpu = Math.max(10, Math.round(origWPt * 100));
              const hHwpu = Math.max(10, Math.round(origHPt * 100));
              vectorSubpaths = parsed.toHwpxSubpathsWithClosed(wHwpu, hHwpu);
              vectorPoints = vectorSubpaths.flatMap((s) => s.points);
            }

            if (rawStrokePath && rawStrokePath !== rawPath) {
              const parsedStroke = SvgPath.parse(rawStrokePath);
              strokeVmlPath = parsedStroke.toVmlPath(1000, 1000);
            }

            pushElement({
              id: child.id,
              name: child.name,
              type: "vector",
              bounds: { x: xPt, y: yPt, width: wPt, height: hPt },
              zIndex: currentZIndex++,
              rotation: (child as any).rotation,
              opacity: child.opacity,
              style,
              vectorPath: vmlPath,
              rawSvgPath: rawPath,
              strokeVectorPath: strokeVmlPath || undefined,
              rawStrokeSvgPath:
                rawStrokePath && rawStrokePath !== rawPath
                  ? rawStrokePath
                  : undefined,
              fillRule,
              vectorPoints,
              vectorSubpaths,
              geometryProvenance: provenance,
              sourceNodeId: child.id,
              sourceNodeType: child.type,
            });
          }
          processChildren(child, effectiveOpacity, childClipBounds);
        } else if (
          child.type === "RECTANGLE" ||
          child.type === "FRAME" ||
          child.type === "COMPONENT" ||
          child.type === "INSTANCE"
        ) {
          emitContainerPaint();

          // Process nested children inside this container
          processChildren(child, effectiveOpacity, childClipBounds);
        } else if (child.type === "GROUP") {
          processChildren(child, effectiveOpacity, childClipBounds);
        } else {
          // Fallback for VECTOR, STAR, ELLIPSE, etc.
          const style = this.extractStyle(child, scaleX);
          if (style.fillColor || style.strokeColor) {
            pushElement({
              id: child.id,
              name: child.name,
              type: "card",
              bounds: { x: xPt, y: yPt, width: wPt, height: hPt },
              zIndex: currentZIndex++,
              rotation: (child as any).rotation,
              opacity: finalElemOpacity,
              style,
              sourceNodeId: child.id,
              sourceNodeType: child.type,
              geometryProvenance: "PRIMITIVE_SHAPE",
            });
          }
          processChildren(child, effectiveOpacity, childClipBounds);
        }
      }
    };

    processChildren(frame, 1.0, rootClip);

    // Sort elements by zIndex
    elements.sort((a, b) => a.zIndex - b.zIndex);

    return {
      pageNumber,
      name: frame.name || `Page ${pageNumber}`,
      frameId: frame.id,
      bounds: {
        x: 0,
        y: 0,
        width: targetWidthPt,
        height: targetHeightPt,
      },
      backgroundColor,
      elements,
    };
  }

  /**
   * Resolves a Figma imageRef to a local CanvasResource.
   */
  private resolveImageResource(imageRef: string): string {
    if (this.imageRefMap.has(imageRef)) {
      return this.imageRefMap.get(imageRef)!;
    }

    this.imageCounter++;
    const dataUrl = Object.prototype.hasOwnProperty.call(this.imageMap, imageRef)
      ? this.imageMap[imageRef] : undefined;

    let data: Uint8Array;
    let mimeType = "image/png";

    if (typeof dataUrl === "string" && dataUrl.startsWith("data:")) {
      const decoded = decodeDataUrl(dataUrl);
      if (decoded) {
        mimeType = decoded.mime || "image/png";
        data = decoded.bytes;
      } else {
        data = new Uint8Array(0);
      }
    } else {
      // 1x1 transparent placeholder
      data = decodeBase64(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
      );
    }

    const format = imageFormat(data, mimeType);
    const resId = `image${this.imageCounter}.${format.ext}`;
    this.resources[resId] = {
      id: resId,
      name: resId,
      mimeType: format.mimeType,
      data,
    };

    this.imageRefMap.set(imageRef, resId);
    return resId;
  }

  /**
   * Extracts visual style (fill, stroke, corner radius) from a Figma node.
   */
  private extractStyle(node: FigmaNode, scale: number): CanvasStyle {
    const style: CanvasStyle = {};

    // 1. Fills
    const fills =
      node.fills && node.fills.length > 0
        ? node.fills
        : (node as any).background && (node as any).background.length > 0
          ? (node as any).background
          : undefined;

    if (fills && fills.length > 0) {
      const visibleFills = fills.filter((f: any) => f.visible !== false);
      const solid = visibleFills.find((f: any) => f.type === "SOLID");
      const gradient = visibleFills.find(
        (f: any) =>
          (f.type === "GRADIENT_LINEAR" || f.type === "GRADIENT_RADIAL") &&
          Array.isArray(f.gradientStops) &&
          f.gradientStops.length > 0,
      );

      if (solid && solid.color) {
        style.fillColor = figmaColorToHex(solid.color);
        style.fillOpacity = solid.opacity ?? solid.color.a ?? 1.0;
      } else if (gradient && gradient.gradientStops && gradient.gradientStops.length > 0) {
        const stops: CanvasGradientStop[] = gradient.gradientStops
          .filter((s: any) => s.color)
          .map((s: any) => ({
            color: figmaColorToHex(s.color),
            opacity: s.color.a ?? 1.0,
            position: typeof s.position === "number" ? s.position : 0,
          }));

        if (stops.length > 0) {
          let angle = 270; // default horizontal left-to-right in VML
          const handles = gradient.gradientHandlePositions;
          if (Array.isArray(handles) && handles.length >= 2) {
            const p0 = handles[0];
            const p1 = handles[1];
            const dx = (p1.x ?? 0) - (p0.x ?? 0);
            const dy = (p1.y ?? 0) - (p0.y ?? 0);
            const thetaScreen = (Math.atan2(dy, dx) * 180) / Math.PI;
            // VML angle formula: 270 - thetaScreen
            let vmlAngle = Math.round(270 - thetaScreen) % 360;
            if (vmlAngle < 0) vmlAngle += 360;
            angle = vmlAngle;
          }

          style.gradient = {
            type: gradient.type === "GRADIENT_RADIAL" ? "radial" : "linear",
            ...(Array.isArray(handles) && handles.length === 3 && handles.every(p => Number.isFinite(p?.x) && Number.isFinite(p?.y))
              && { handles: handles.map(({ x, y }: { x: number; y: number }) => ({ x, y })) }),
            angle,
            stops,
          };
          // Keep a solid fallback for paint types the target cannot express.
          style.fillColor = stops[0].color;
          style.fillOpacity = gradient.opacity ?? stops[0].opacity ?? 1.0;
        }
      }
    } else if ((node as any).backgroundColor) {
      const bg = (node as any).backgroundColor;
      if (bg && (bg.a ?? 1) > 0) {
        style.fillColor = figmaColorToHex(bg);
        style.fillOpacity = bg.a ?? 1.0;
      }
    }

    // 2. Strokes
    const rawWeight =
      typeof node.strokeWeight === "number" ? node.strokeWeight : 1;
    const isw = (node as any).individualStrokeWeights as
      | { top?: number; right?: number; bottom?: number; left?: number }
      | undefined;

    let hasNonZeroWeight = rawWeight > 0;
    if (isw) {
      style.borderSides = {
        top: typeof isw.top === "number" ? isw.top * scale : undefined,
        right: typeof isw.right === "number" ? isw.right * scale : undefined,
        bottom: typeof isw.bottom === "number" ? isw.bottom * scale : undefined,
        left: typeof isw.left === "number" ? isw.left * scale : undefined,
      };
      hasNonZeroWeight =
        (style.borderSides.top ?? 0) > 0 ||
        (style.borderSides.right ?? 0) > 0 ||
        (style.borderSides.bottom ?? 0) > 0 ||
        (style.borderSides.left ?? 0) > 0;
    }

    if (hasNonZeroWeight && node.strokes && node.strokes.length > 0) {
      const stroke = node.strokes.find(
        (s) => s.type === "SOLID" && s.visible !== false,
      );
      if (stroke && stroke.color) {
        style.strokeColor = figmaColorToHex(stroke.color);
        style.strokeWidth = rawWeight * scale;
        const dashes = (node as any).strokeDashes;
        if (dashes && dashes.length > 0) {
          style.strokeDashed = true;
        }
        if (
          node.strokeAlign === "INSIDE" ||
          node.strokeAlign === "OUTSIDE" ||
          node.strokeAlign === "CENTER"
        ) {
          style.strokeAlign = node.strokeAlign;
        } else {
          style.strokeAlign = "INSIDE";
        }
      }
    }

    // 3. Corner Radius
    if (
      Array.isArray(node.rectangleCornerRadii) &&
      node.rectangleCornerRadii.length === 4
    ) {
      const radii = node.rectangleCornerRadii.map((r) => (r || 0) * scale) as [
        number,
        number,
        number,
        number,
      ];
      style.cornerRadii = radii;
      const nonZero = radii.filter((r) => r > 0);
      if (nonZero.length > 0) {
        style.cornerRadius =
          nonZero.reduce((a, b) => a + b, 0) / nonZero.length;
      }
    } else if (node.cornerRadius) {
      style.cornerRadius = node.cornerRadius * scale;
    }

    // 4. Drop Shadow Effect
    if (node.effects && Array.isArray(node.effects)) {
      const shadowEffect = node.effects.find(
        (e: any) => e.type === "DROP_SHADOW" && e.visible !== false,
      );
      if (shadowEffect && shadowEffect.color) {
        style.shadow = {
          color: figmaColorToHex(shadowEffect.color),
          opacity:
            typeof shadowEffect.color.a === "number"
              ? shadowEffect.color.a
              : 1.0,
          offsetX: (shadowEffect.offset?.x || 0) * scale,
          offsetY: (shadowEffect.offset?.y || 0) * scale,
          blur: (shadowEffect.radius || 0) * scale,
          spread: (shadowEffect.spread || 0) * scale,
        };
      }
    }

    return style;
  }

  /**
   * Builds an exact SVG path in [0..1000, 0..1000] coordinate space for an ELLIPSE node
   * that defines Figma arcData (donut sector or pie slice).
   */
  private buildEllipseArcSvgPath(
    startAngle: number,
    endAngle: number,
    innerRadius: number,
  ): string {
    const cx = 500;
    const cy = 500;
    const outerR = 500;
    const innerR = Math.max(0, Math.min(499, outerR * innerRadius));
    const delta = endAngle - startAngle;
    const segments = Math.max(1, Math.ceil(Math.abs(delta) / (Math.PI / 2)));
    const dTheta = delta / segments;
    const alpha = (4 / 3) * Math.tan(dTheta / 4);

    const parts: string[] = [];

    const x0 = cx + outerR * Math.cos(startAngle);
    const y0 = cy + outerR * Math.sin(startAngle);
    parts.push(`M ${x0.toFixed(3)} ${y0.toFixed(3)}`);

    for (let i = 0; i < segments; i++) {
      const t0 = startAngle + i * dTheta;
      const t1 = t0 + dTheta;
      const p0x = cx + outerR * Math.cos(t0);
      const p0y = cy + outerR * Math.sin(t0);
      const p1x = cx + outerR * Math.cos(t1);
      const p1y = cy + outerR * Math.sin(t1);
      const cp1x = p0x - alpha * outerR * Math.sin(t0);
      const cp1y = p0y + alpha * outerR * Math.cos(t0);
      const cp2x = p1x + alpha * outerR * Math.sin(t1);
      const cp2y = p1y - alpha * outerR * Math.cos(t1);
      parts.push(
        `C ${cp1x.toFixed(3)} ${cp1y.toFixed(3)} ${cp2x.toFixed(3)} ${cp2y.toFixed(3)} ${p1x.toFixed(3)} ${p1y.toFixed(3)}`,
      );
    }

    if (innerR > 0.5) {
      const ixEnd = cx + innerR * Math.cos(endAngle);
      const iyEnd = cy + innerR * Math.sin(endAngle);
      parts.push(`L ${ixEnd.toFixed(3)} ${iyEnd.toFixed(3)}`);

      const revAlpha = -alpha;
      for (let i = 0; i < segments; i++) {
        const t0 = endAngle - i * dTheta;
        const t1 = t0 - dTheta;
        const p0x = cx + innerR * Math.cos(t0);
        const p0y = cy + innerR * Math.sin(t0);
        const p1x = cx + innerR * Math.cos(t1);
        const p1y = cy + innerR * Math.sin(t1);
        const cp1x = p0x - revAlpha * innerR * Math.sin(t0);
        const cp1y = p0y + revAlpha * innerR * Math.cos(t0);
        const cp2x = p1x + revAlpha * innerR * Math.sin(t1);
        const cp2y = p1y - revAlpha * innerR * Math.cos(t1);
        parts.push(
          `C ${cp1x.toFixed(3)} ${cp1y.toFixed(3)} ${cp2x.toFixed(3)} ${cp2y.toFixed(3)} ${p1x.toFixed(3)} ${p1y.toFixed(3)}`,
        );
      }
      parts.push("Z");
    } else {
      parts.push(`L ${cx} ${cy} Z`);
    }

    return parts.join(" ");
  }

  /**
   * Extracts text runs from a Figma TEXT node, taking into account
   * character style overrides if present.
   */
  private extractTextAlign(
    node: FigmaNode,
  ): "left" | "center" | "right" | "justify" {
    const align = node.style?.textAlignHorizontal;
    if (align === "CENTER") return "center";
    if (align === "RIGHT") return "right";
    if (align === "JUSTIFIED") return "justify";
    return "left";
  }

}
