import { Document, Footer, Header, Packer, PageNumber, Paragraph, SectionType, TextRun } from "docx";
import JSZip from "jszip";
import { expect, it } from "vitest";
import { CanvasPipeline } from "../src/canvas/pipeline/canvasPipeline.js";

it("keeps continuous sections together and emits the blank page between facing sections", async () => {
  const section = (name: string, type: typeof SectionType[keyof typeof SectionType]) => ({
    properties: { type },
    headers: { default: new Header({ children: [new Paragraph("Header " + name)] }) },
    footers: { default: new Footer({ children: [new Paragraph({ children: [
      new TextRun("Page "), new TextRun({ children: [PageNumber.CURRENT, "/", PageNumber.TOTAL_PAGES,
        " S", PageNumber.CURRENT_SECTION, ":", PageNumber.TOTAL_PAGES_IN_SECTION] }),
    ] })] }) },
    children: [new Paragraph(name)],
  });
  const source = await Packer.toBuffer(new Document({ sections: [
    section("Alpha", SectionType.NEXT_PAGE), section("Bravo", SectionType.CONTINUOUS),
    section("Charlie", SectionType.NEXT_PAGE), section("Delta", SectionType.EVEN_PAGE), section("Echo", SectionType.ODD_PAGE),
  ] }));
  const out = await new CanvasPipeline().convertDocxToHwpx(source);
  const pages = out.canvasDocument.pages;
  expect(pages.map(p => p.elements.map(e => e.textRuns?.map(r => r.text).join("")))).toEqual([
    ["Alpha", "Bravo", "Header Alpha", "Page 1/5 S1:1"], ["Charlie", "Header Charlie", "Page 2/5 S3:1"],
    [], ["Delta", "Header Delta", "Page 4/5 S4:1"], ["Echo", "Header Echo", "Page 5/5 S5:1"],
  ]);
  const [first, second] = pages[0].elements;
  expect(second.bounds.y).toBeCloseTo(first.bounds.y + first.bounds.height);
  const pkg = await JSZip.loadAsync(out.hwpxBuffer!);
  const xml = await pkg.file("Contents/section0.xml")!.async("string");
  expect(xml.match(/pageBreak="1"/g)).toHaveLength(4);
});

it("starts on a new sheet when a continuous Word section changes paper size", async () => {
  const source = await Packer.toBuffer(new Document({ sections: [
    { children: [new Paragraph("Portrait")] },
    { properties: { type: SectionType.CONTINUOUS, page: { size: { width: 10000, height: 8000 } } },
      children: [new Paragraph("Diagram")] },
  ] }));
  const pages = (await new CanvasPipeline().convertDocxToHwpx(source)).canvasDocument.pages;
  expect(pages.map(p => p.elements[0].textRuns![0].text)).toEqual(["Portrait", "Diagram"]);
  expect(pages[1].bounds).toMatchObject({ width: 500, height: 400 });
});
