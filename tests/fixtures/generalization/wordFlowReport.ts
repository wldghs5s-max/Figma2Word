import {
  Document, Footer, Header, HeadingLevel, HeightRule, HorizontalPositionRelativeFrom, ImageRun,
  LevelFormat, LineRuleType, Packer, PageBreak, PageNumber, PageOrientation, Paragraph, Table,
  TableCell, TableRow, TextRun, VerticalPositionRelativeFrom, WidthType,
} from "docx";

const pixel = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEklEQVR4nGMUWDWdgYGBiQEMAA9vAVVDA9KiAAAAAElFTkSuQmCC", "base64");

// Small, fully local document that exercises the same sections in Word and the web importer.
export function makeWordFlowReport() {
  const image = (floating = false) => new ImageRun({
    type: "png", data: pixel, transformation: { width: 24, height: 16 },
    floating: floating ? {
      horizontalPosition: { relative: HorizontalPositionRelativeFrom.PAGE, offset: 320 * 12700 },
      verticalPosition: { relative: VerticalPositionRelativeFrom.PAGE, offset: 100 * 12700 },
    } : undefined,
  });
  const spacing = { before: 160, after: 200, line: 360, lineRule: LineRuleType.EXACT };
  const text = (s: string, bold = false) => new TextRun({ text: s, bold, font: "Arial", size: 22 });
  const row = (i: number) => new TableRow({
    tableHeader: i === 0, cantSplit: true, height: { value: 480, rule: HeightRule.EXACT },
    children: i === 0
      ? [new TableCell({ columnSpan: 2, children: [new Paragraph("REGISTER")] })]
      : [new TableCell({ children: [new Paragraph("Item-" + String(i).padStart(2, "0"))] }),
        new TableCell({ children: [new Paragraph({ children: [i === 2 ? image() : text("OK")] })] })],
  });
  const margin = { left: 600, right: 600, top: 800, bottom: 800, header: 240, footer: 240 };
  const size = { width: 8400, height: 9800 };
  return Packer.toBuffer(new Document({
    numbering: { config: [{ reference: "steps", levels: [0, 1].map(level => ({
      level, format: LevelFormat.DECIMAL, text: level ? "%1.%2" : "%1.", start: 1,
      style: { paragraph: { indent: { left: 360 * (level + 1), hanging: 360 } } },
    })) }] },
    sections: [{
      properties: { page: { margin, size } },
      headers: { default: new Header({ children: [new Paragraph("REPORT")] }) },
      footers: { default: new Footer({ children: [new Paragraph({ children: [
        new TextRun({ children: ["Page ", PageNumber.CURRENT, "/", PageNumber.TOTAL_PAGES] }),
      ] })] }) },
      children: [
        new Paragraph({ heading: HeadingLevel.HEADING_1, children: [text("Cover"), image(true)] }),
        new Paragraph({ children: [new PageBreak(), text("Overview")] }),
        new Paragraph({ heading: HeadingLevel.HEADING_2, text: "Scope" }),
        new Paragraph({ spacing, children: [text("Review "), text("highlights", true)] }),
        ...[0, 1, 0].map((level, i) => new Paragraph({
          spacing, numbering: { reference: "steps", level }, children: [text("Task-" + i)],
        })),
        new Paragraph({ spacing, children: [text("Icon"), image()] }),
        new Table({ columnWidths: [3600, 3600], width: { size: 7200, type: WidthType.DXA },
          rows: Array.from({ length: 29 }, (_, i) => row(i)) }),
        new Paragraph("End of register"),
      ],
    }, {
      properties: { page: { margin, size: { ...size, orientation: PageOrientation.LANDSCAPE } } },
      children: [new Paragraph("Landscape appendix")],
    }],
  }));
}

export function makeInlineReport() {
  const children = ["Arial", "Times New Roman", "Courier New"].flatMap(font =>
    ["Invoice 1048", "iiiiii llllll", "WWW MMM", "file details:"].map((label, i) => {
      const size = [20, 24, 26, 32][i];
      return new Paragraph({
        spacing: { line: 480, lineRule: LineRuleType.EXACT, after: 160, before: 0 },
        children: [
          new TextRun({ text: label, font, size, color: "1F54AB" }),
          new ImageRun({ type: "png", data: pixel, transformation: { width: 16, height: 16 } }),
          new TextRun({ text: " End", font, size, color: "B71212" }),
        ],
      });
    }));
  return Packer.toBuffer(new Document({ sections: [{ children, properties: { page: {
    size: { width: 8400, height: 9800 }, margin: { top: 600, bottom: 600, left: 600, right: 600 },
  } } }] }));
}
