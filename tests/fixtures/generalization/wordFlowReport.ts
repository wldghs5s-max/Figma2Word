import JSZip from "jszip";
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

export function makeInlineBreakReport() {
  const text = (label: string, breaks = 0, color = "1F54AB") =>
    new TextRun({ text: label, break: breaks, font: "Arial", size: 24, color });
  const icon = () => new ImageRun({ type: "png", data: pixel, transformation: { width: 16, height: 16 } });
  const spacing = { line: 480, lineRule: LineRuleType.EXACT, before: 0, after: 160 };
  const end = () => text(" End", 0, "B71212");
  const children = (["left", "center", "right"] as const).map(alignment =>
    new Paragraph({ alignment, spacing, children: [
      text("Section"), text("Part A ", 1), icon(), end(),
      text("Part B ", 1), icon(), end(), text("Last ", 2), icon(), end(),
    ] }));
  children.push(new Paragraph({ spacing, children: [text("Summary")] }));
  return Packer.toBuffer(new Document({ sections: [{ children, properties: { page: {
    size: { width: 8400, height: 9800 }, margin: { top: 600, bottom: 600, left: 600, right: 600 },
  } } }] }));
}

export function makeInlineStoryReport() {
  const text = (value: string, breaks = 0) =>
    new TextRun({ text: value, break: breaks, font: "Arial", size: 24, color: "1F54AB" });
  const icon = () => new ImageRun({ type: "png", data: pixel, transformation: { width: 16, height: 16 } });
  const spacing = { line: 480, lineRule: LineRuleType.EXACT, before: 0, after: 0 };
  const story = (name: string) => new Paragraph({ spacing, children: [
    text(name + " A "), icon(), text(name + " B ", 1), icon(),
  ] });
  return Packer.toBuffer(new Document({ sections: [{
    properties: { page: { size: { width: 8400, height: 9800 },
      margin: { top: 1600, bottom: 1600, left: 600, right: 600, header: 400, footer: 400 } } },
    headers: { default: new Header({ children: [story("Header")] }) },
    footers: { default: new Footer({ children: [story("Footer")] }) },
    children: [
      new Paragraph({ spacing, children: [text("Start", 1), text("", 1), icon(), text("Next", 1), text("", 1)] }),
      new Paragraph({ spacing, children: [text("Body")] }),
      new Paragraph({ spacing: { ...spacing, line: 240, lineRule: LineRuleType.AUTO },
        children: [text("One "), icon(), text("Two ", 1), icon()] }),
    ],
  }] }));
}

export function makeInlineWrapReport() {
  const samples = [
    ["Arial", "The registration status for the north office has changed ", " Please open the document and check the revision date."],
    ["Arial", "일정 확인 후 Project Alpha 진행 상황을 공유합니다. ", " 제출 자료와 변경 사항을 모두 확인해 주세요."],
    ["Courier New", "A simple set of column labels and values ", " can flow into the next line automatically."],
    ["Arial", "Fill in the list of file titles in the initial listing ", " then review it."],
    ["Times New Roman", "The invoice was sent to the central administration office. ", " Please include the original file and receipt."],
    ["Arial", "Before sending the final copy, please read the instructions and check the list below. ", " Save the document."],
  ];
  const spacing = { line: 440, lineRule: LineRuleType.EXACT, before: 0, after: 160 };
  const children = samples.map(([font, left, right]) => new Paragraph({ spacing, children: [
    new TextRun({ text: left, font, size: 24, color: "1F54AB" }),
    new ImageRun({ type: "png", data: pixel, transformation: { width: 16, height: 16 } }),
    new TextRun({ text: right, font, size: 24, color: "B71212" }),
  ] }));
  children.push(new Paragraph({ spacing, children: [new TextRun({ text: "End of report", font: "Arial", size: 24 })] }));
  return Packer.toBuffer(new Document({ sections: [{ children, properties: { page: {
    size: { width: 8400, height: 9800 }, margin: { top: 600, bottom: 600, left: 600, right: 600 },
  } } }] }));
}

export function makeInlinePageReport() {
  const spacing = { line: 440, lineRule: LineRuleType.EXACT, before: 0, after: 100 };
  const children = Array.from({ length: 8 }, (_, index) => {
    const number = String(index + 1).padStart(2, "0");
    return [
      new TextRun({ text: "Chapter " + number + " lists the scheduled activities and materials for the workshop ",
        font: "Courier New", size: 24, color: "1F54AB" }),
      new ImageRun({ type: "png", data: pixel, transformation: { width: 16, height: 16 } }),
      new TextRun({ text: " Keep the reference sheet for review. ", font: "Courier New", size: 24,
        bold: true, color: "B71212" }),
    ];
  }).flat();
  return Packer.toBuffer(new Document({ sections: [{
    children: [new Paragraph({ spacing, children }), new Paragraph({ spacing, text: "End" })],
    properties: { page: { size: { width: 8400, height: 5200 },
      margin: { top: 600, bottom: 600, left: 600, right: 600 } } },
  }] }));
}

export function makeWrappedHeaderReport() {
  const spacing = { line: 440, lineRule: LineRuleType.EXACT, before: 0, after: 0 };
  const text = (label: string, color = "1F54AB") => new TextRun({ text: label, font: "Arial", size: 24, color });
  const mixed = () => new Paragraph({ spacing, children: [
    text("The registration status for the north office has changed "),
    new ImageRun({ type: "png", data: pixel, transformation: { width: 16, height: 16 } }),
    text(" Please open the document and check the revision date.", "B71212"),
  ] });
  const marker = (name: string) => new Paragraph({ spacing, children: [text(name, "111111")] });
  return Packer.toBuffer(new Document({ sections: [{
    headers: { default: new Header({ children: [mixed(), marker("Header end")] }) },
    footers: { default: new Footer({ children: [mixed(), marker("Footer end")] }) },
    properties: { page: { size: { width: 8400, height: 9800 },
      margin: { top: 2200, bottom: 2200, left: 600, right: 600, header: 400, footer: 400 } } },
    children: [
      new Table({ width: { size: 7200, type: WidthType.DXA }, columnWidths: [7200],
        rows: [mixed(), new Paragraph({ spacing, children: [text("Fill in the list of file titles in the initial listing before filing.")] }),
          new Paragraph({ spacing, children: [text("WWW MMM WWW MMM WWW MMM WWW MMM WWW MMM WWW MMM")] })]
          .map(p => new TableRow({ children: [new TableCell({ children: [p] })] })) }),
      marker("Table end"),
    ],
  }] }));
}

export function makeIndentReport() {
  const spacing = { line: 400, lineRule: LineRuleType.EXACT, before: 0, after: 160 };
  const text = (s: string, next = false) => new TextRun({ text: s, font: "Courier New", size: 24,
    color: next ? "B71212" : "1F54AB", break: next ? 1 : 0 });
  const pair = (label: string) => [text(label), text("Continuation", true)];
  const auto = "First line and a continuation line for this paragraph of text.";
  return Packer.toBuffer(new Document({
    styles: { paragraphStyles: [
      { id: "Inset", name: "Inset", paragraph: { indent: { left: 720, right: 1080, firstLine: 480 } } },
      { id: "Derived", name: "Derived", basedOn: "Inset", paragraph: { indent: { left: 1080 } } },
    ] },
    sections: [{ properties: { page: { size: { width: 8400, height: 9800 },
      margin: { top: 600, bottom: 600, left: 600, right: 600 } } }, children: [
      new Paragraph({ spacing, indent: { left: 360, firstLine: 720 }, children: pair("First") }),
      new Paragraph({ spacing, indent: { left: 1080, hanging: 720 }, children: pair("Hanging") }),
      new Paragraph({ spacing, style: "Derived", children: pair("Inherited") }),
      new Paragraph({ spacing, style: "Derived", indent: { left: 0, firstLine: 0 }, children: pair("Reset") }),
      new Paragraph({ spacing, indent: { left: 360, firstLine: 720, right: 720 }, children: [text(auto)] }),
      new Paragraph({ spacing, indent: { left: 1080, hanging: 720, right: 720 }, children: [text(auto)] }),
      new Paragraph({ spacing, alignment: "right", indent: { right: 1200 }, children: pair("Right") }),
      new Paragraph({ spacing, indent: { left: 540, right: 1800 }, children: [text("Narrow lines leave less room for these words.")] }),
      new Paragraph({ spacing, children: [text("End")] }),
    ] }],
  }));
}

export function makeListIndentReport() {
  const spacing = { line: 400, lineRule: LineRuleType.EXACT, before: 0, after: 160 };
  const text = (s: string, next = false) => new TextRun({ text: s, font: "Arial", size: 24,
    color: next ? "B71212" : "1F54AB", break: next ? 1 : 0 });
  return Packer.toBuffer(new Document({
    numbering: { config: [{ reference: "agenda", levels: [0, 1].map(level => ({
      level, format: LevelFormat.DECIMAL, text: level ? "%1.%2" : "%1.", start: 1,
      alignment: "left" as const, style: { paragraph: { indent: { left: (level + 1) * 720, hanging: 720 } } },
    })) }] },
    sections: [{ properties: { page: { size: { width: 8400, height: 9800 },
      margin: { top: 600, bottom: 600, left: 600, right: 600 } } }, children: [
      ...[0, 1, 1, 0, 1, 0].map(level => new Paragraph({ spacing, numbering: { reference: "agenda", level },
        children: [text("Agenda item"), text("Continuation", true)] })),
      new Paragraph({ spacing, numbering: { reference: "agenda", level: 0 },
        children: [text("Agenda item with enough text to automatically continue on the following line.")] }),
      new Paragraph({ spacing, children: [text("End")] }),
    ] }],
  }));
}

export function makeMixedIndentReport() {
  const spacing = { line: 400, lineRule: LineRuleType.EXACT, before: 0, after: 160 };
  const text = (s: string, next = false) => new TextRun({ text: s, font: "Courier New", size: 24,
    color: next ? "B71212" : "1F54AB", break: next ? 1 : 0 });
  const pair = (hanging: boolean, wrap: boolean) => new Paragraph({
    spacing, indent: hanging ? { left: 1080, hanging: 720, right: 720 } : { left: 360, firstLine: 720, right: 720 },
    children: [
      text(hanging ? "Hanging " : "First "),
      new ImageRun({ type: "png", data: pixel, transformation: { width: 16, height: 16 } }),
      text(wrap ? " followed by more text to trigger automatic wrapping for this line." : " marker"),
      text("Continuation", true),
    ],
  });
  return Packer.toBuffer(new Document({ sections: [{
    properties: { page: { size: { width: 8400, height: 9800 },
      margin: { top: 600, bottom: 600, left: 600, right: 600 } } },
    children: [pair(false, false), pair(true, false), pair(false, true), pair(true, true),
      new Table({ width: { size: 7200, type: WidthType.DXA }, columnWidths: [7200],
        rows: [false, true].map(hanging => new TableRow({
          children: [new TableCell({ children: [pair(hanging, true)] })],
        })) }),
      new Paragraph({ spacing, children: [text("End")] }),
    ],
  }] }));
}

const scriptFonts = (ascii: string, eastAsia: string) => ({ ascii, hAnsi: ascii, eastAsia });
const mixedSpacing = { line: 440, lineRule: LineRuleType.EXACT, before: 0, after: 120 };
const mixedPage = { size: { width: 8400, height: 9800 },
  margin: { top: 600, bottom: 600, left: 600, right: 600 } };

export function makeScriptFontsReport() {
  const marker = () => new ImageRun({ type: "png", data: pixel, transformation: { width: 16, height: 16 } });
  const row = (label: string, ascii: string, eastAsia: string) => new Paragraph({
    spacing: mixedSpacing, children: [
      new TextRun({ text: label, size: 24, color: "1F54AB", font: scriptFonts(ascii, eastAsia) }), marker(),
      new TextRun({ text: " 끝", size: 24, color: "B71212", font: scriptFonts(ascii, eastAsia) }),
    ],
  });
  const rows = () => [
    row("일정 확인  WWW MMM WWW MMM", "Courier New", "Nanum Gothic"),
    row("일정 확인  WWW MMM WWW MMM", "Arial", "Nanum Gothic"),
    row("일정 확인  WWW MMM WWW MMM", "Times New Roman", "Nanum Myeongjo"),
    row("검토  initial filing list in italic", "Arial", "Nanum Myeongjo"),
    row("검토  initial filing list in italic", "Courier New", "Nanum Gothic"),
  ];
  return Packer.toBuffer(new Document({ sections: [{
    properties: { page: mixedPage },
    children: [...rows(), new Table({ width: { size: 7200, type: WidthType.DXA }, columnWidths: [7200],
      rows: rows().map(p => new TableRow({ children: [new TableCell({ children: [p] })] })) })],
  }] }));
}

export function makeScriptWrapReport() {
  const narrow = "문서 검토  Fill in the list of file titles in the initial listing before filing.";
  const wide = "주간 보고  WWW MMM WWW MMM WWW MMM WWW MMM WWW";
  const children = Array.from({ length: 8 }, (_, index) => {
    const row = new Paragraph({ spacing: mixedSpacing, children: [
      new TextRun({ text: index % 2 ? wide : narrow, size: 24, color: "1F54AB",
        font: scriptFonts("Arial", index % 2 ? "Nanum Myeongjo" : "Nanum Gothic") }),
    ] });
    const label = new Paragraph({ spacing: mixedSpacing,
      children: [new TextRun({ text: "Row " + (index + 1), size: 24, font: "Arial", color: "B71212" })] });
    return [row, label];
  }).flat();
  return Packer.toBuffer(new Document({ sections: [{ properties: { page: mixedPage }, children }] }));
}

export function makeHangulWidthReport() {
  const syllables = "가나다라마바사아자차카타파하".repeat(3);
  const fonts = ["Nanum Gothic", "Nanum Myeongjo", "Apple SD Gothic Neo"];
  const children = fonts.flatMap((eastAsia, index) => {
    const fitting = index === 2 ? 34 : 31;
    return [fitting, fitting + 1].flatMap(count => [
      new Paragraph({ spacing: mixedSpacing, children: [new TextRun({
        text: syllables.slice(0, count), size: 24, color: "1F54AB", font: scriptFonts("Arial", eastAsia),
      })] }),
      new Paragraph({ spacing: mixedSpacing, children: [new TextRun({
        text: eastAsia + " " + count, size: 24, color: "B71212", font: "Arial",
      })] }),
    ]);
  });
  return Packer.toBuffer(new Document({ sections: [{ properties: { page: mixedPage }, children }] }));
}

/** Use conflicting cached names to detect importers that skip the document's linked theme. */
export async function makeThemeFontsReport() {
  const pkg = await JSZip.loadAsync(await makeScriptFontsReport());
  const read = (name: string) => pkg.file(name)!.async("string");
  const theme = await read("word/theme/theme1.xml");
  const updated = theme.replace(/<a:(major|minor)Font>.*?<\/a:\1Font>/gs, (block, kind) => {
    const major = kind === "major";
    return block.replace(/<a:latin [^>]*\/>/, '<a:latin typeface="' + (major ? "Courier New" : "Arial") + '"/>')
      .replace(/<a:font script="Hang" [^>]*\/>/,
        '<a:font script="Hang" typeface="' + (major ? "Nanum Gothic" : "Nanum Myeongjo") + '"/>');
  });
  pkg.file("word/theme/alternate.xml", updated);
  pkg.remove("word/theme/theme1.xml");
  for (const part of ["word/_rels/document.xml.rels", "[Content_Types].xml"]) {
    pkg.file(part, (await read(part)).replace("theme/theme1.xml", "theme/alternate.xml"));
  }
  pkg.file("word/settings.xml", (await read("word/settings.xml")).replace("</w:settings>",
    '<w:themeFontLang w:val="en-US" w:eastAsia="ko-KR"/></w:settings>'));
  pkg.file("word/document.xml", (await read("word/document.xml")).replace(/<w:rFonts\b[^>]*\/>/g, tag => {
    const kind = tag.includes('w:ascii="Courier New"') ? "major" : "minor";
    return '<w:rFonts w:ascii="Times New Roman" w:eastAsia="AppleMyungjo" w:asciiTheme="' + kind +
      'HAnsi" w:hAnsiTheme="' + kind + 'HAnsi" w:eastAsiaTheme="' + kind + 'EastAsia"/>';
  }));
  return pkg.generateAsync({ type: "nodebuffer" });
}

/** Multiple markers expose accumulated advances, including centered and right-aligned text. */
export function makeInlineAlignmentReport() {
  const text = (label: string, color = "1F54AB") => new TextRun({ text: label, font: "Arial", size: 24, color });
  const picture = (width = 16) => new ImageRun({ type: "png", data: pixel, transformation: { width, height: 16 } });
  const row = (alignment: "left" | "center" | "right", children: (TextRun | ImageRun)[]) =>
    new Paragraph({ alignment, spacing: mixedSpacing, children });
  const pair = (align: "left" | "center" | "right") => row(align, [
    text("Invoice "), picture(), text(" Status "), picture(24), text(" End", "B71212"),
  ]);
  const header = row("right", [picture(), text(" Header "), picture(24)]);
  const footer = row("center", [text("Footer "), picture(24), text(" Rev."), picture()]);
  const children = [
    pair("left"), pair("center"), pair("right"),
    row("left", [text("Start "), picture(), picture(24), text(" End", "B71212")]),
    row("center", [picture(), text(" Confirmed ", "B71212"), picture()]),
    row("right", [text("Approved "), picture(), text(" Next "), picture()]),
    row("left", [text("Item "), picture(), text(" also "), picture(), text(" includes "), picture(), text(" End", "B71212")]),
    row("right", [picture(24), text(" Document approved", "B71212")]),
    row("left", [text("The registration status for the north office has changed "), picture(),
      text(" Please open the document and check the revision date.", "B71212")]),
  ];
  return Packer.toBuffer(new Document({ sections: [{
    headers: { default: new Header({ children: [header] }) },
    footers: { default: new Footer({ children: [footer] }) },
    properties: { page: { ...mixedPage, margin: { ...mixedPage.margin, top: 1400, bottom: 1400, header: 400, footer: 400 } } },
    children,
  }] }));
}

/** A single column with independent alignment, empty lines and mixed paragraph gaps. */
export function makeCellAlignmentReport() {
  const line = (name: string, alignment: "left" | "center" | "right", height: number,
    before = 0, after = 0, left = 0, right = 0) => new Paragraph({
    alignment, spacing: { line: height * 20, lineRule: LineRuleType.EXACT, before: before * 20, after: after * 20 },
    indent: { left: left * 20, right: right * 20 },
    children: name ? [
      new TextRun({ text: name + " ", font: "Arial", size: 24, color: "1F54AB" }),
      new ImageRun({ type: "png", data: pixel, transformation: { width: 16, height: 16 } }),
      new TextRun({ text: " End", font: "Arial", size: 24, color: "B71212" }),
    ] : [],
  });
  const sets = [
    [line("Alpha", "left", 22, 0, 6), line("Beta", "center", 28, 12, 10), line("Gamma", "right", 20, 3)],
    [line("Left", "right", 26, 0, 5, 0, 36), line("", "center", 10, 3, 8), line("Right", "left", 22, 6, 0, 42)],
    [line("Signed", "center", 24, 0, 4, 50, 10), line("Approved", "right", 30, 10, 4, 0, 24)],
    [line("Received", "left", 20, 0, 8, 18), line("Reviewed", "center", 24, 6, 6), line("Closed", "right", 26, 8)],
  ];
  const grid = new Table({ width: { size: 7200, type: WidthType.DXA }, columnWidths: [7200],
    rows: sets.map(children => new TableRow({ children: [new TableCell({ children })] })) });
  return Packer.toBuffer(new Document({ sections: [{ properties: { page: mixedPage }, children: [grid] }] }));
}
