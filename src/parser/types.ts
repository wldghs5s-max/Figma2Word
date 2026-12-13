/**
 * Figma API & JSON export raw node definitions
 */

export interface FigmaColor {
  r: number; // 0 to 1 in Figma API
  g: number;
  b: number;
  a?: number;
}

export interface FigmaPaint {
  type: "SOLID" | "IMAGE" | "GRADIENT_LINEAR" | "GRADIENT_RADIAL" | string;
  visible?: boolean;
  opacity?: number;
  color?: FigmaColor;
  imageRef?: string;
  gradientStops?: { color: FigmaColor; position?: number }[];
  gradientHandlePositions?: { x: number; y: number }[];
}

export interface FigmaBoundingBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface FigmaTypeStyle {
  fontFamily?: string;
  fontPostScriptName?: string;
  fontSize?: number;
  fontWeight?: number | string;
  textAlignHorizontal?: "LEFT" | "CENTER" | "RIGHT" | "JUSTIFIED";
  textAutoResize?: "NONE" | "HEIGHT" | "WIDTH_AND_HEIGHT" | "TRUNCATE";
  textAlignVertical?: "TOP" | "CENTER" | "BOTTOM";
  letterSpacing?: number;
  lineHeightPx?: number;
  lineHeightUnit?: string;
  lineHeightPercentFontSize?: number;
  italic?: boolean;
  textDecoration?: "NONE" | "UNDERLINE" | "STRIKETHROUGH";
  fills?: FigmaPaint[];
}

export type FigmaNodeType =
  | "DOCUMENT"
  | "CANVAS"
  | "FRAME"
  | "GROUP"
  | "SECTION"
  | "TEXT"
  | "RECTANGLE"
  | "LINE"
  | "ELLIPSE"
  | "VECTOR"
  | "INSTANCE"
  | "COMPONENT"
  | string;

export interface FigmaNode {
  id: string;
  name: string;
  type: FigmaNodeType;
  visible?: boolean;
  children?: FigmaNode[];
  absoluteBoundingBox?: FigmaBoundingBox;
  size?: { x: number; y: number };
  rotation?: number;
  fills?: FigmaPaint[];
  strokes?: FigmaPaint[];
  strokeWeight?: number;
  strokeAlign?: "INSIDE" | "CENTER" | "OUTSIDE" | string;
  cornerRadius?: number;
  rectangleCornerRadii?: [number, number, number, number];
  opacity?: number;
  clipsContent?: boolean;
  effects?: any[];

  // Auto Layout attributes
  layoutPositioning?: "AUTO" | "ABSOLUTE";
  primaryAxisSizingMode?: "FIXED" | "AUTO";
  layoutGrow?: number;
  layoutSizingHorizontal?: "FIXED" | "HUG" | "FILL";
  layoutSizingVertical?: "FIXED" | "HUG" | "FILL";
  layoutMode?: "NONE" | "HORIZONTAL" | "VERTICAL" | "GRID" | string;
  layoutWrap?: "NO_WRAP" | "WRAP";
  counterAxisSpacing?: number;
  counterAxisAlignContent?: "AUTO" | "SPACE_BETWEEN";
  primaryAxisAlignItems?: "MIN" | "CENTER" | "MAX" | "SPACE_BETWEEN";
  counterAxisAlignItems?: "MIN" | "CENTER" | "MAX" | "BASELINE";
  itemSpacing?: number;
  paddingLeft?: number;
  paddingRight?: number;
  paddingTop?: number;
  paddingBottom?: number;

  // Figma Grid Auto Layout attributes
  gridRowCount?: number;
  gridColumnCount?: number;
  gridRowGap?: number;
  gridColumnGap?: number;
  gridRowSpan?: number;
  gridColumnSpan?: number;
  gridRowAnchorIndex?: number;
  gridColumnAnchorIndex?: number;

  // Text attributes
  characters?: string;
  textAutoResize?: FigmaTypeStyle["textAutoResize"];
  style?: FigmaTypeStyle;
  characterStyleOverrides?: number[];
  styleOverrideTable?: Record<string | number, FigmaTypeStyle>;

  // Image metadata map (when images are embedded or referenced)
  imageRef?: string;
}

export interface FigmaFileResponse {
  name: string;
  lastModified?: string;
  version?: string;
  document: FigmaNode;
}

/** A saved nodes response may include missing nodes or unwrapped exports. */
export interface FigmaNodesResponse {
  name?: string;
  nodes: Record<string, { document: FigmaNode | null } | FigmaNode | null>;
  imageMap?: Record<string, string>;
}

