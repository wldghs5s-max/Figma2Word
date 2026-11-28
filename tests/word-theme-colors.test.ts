import JSZip from "jszip";
import { expect, it } from "vitest";
import { CanvasPipeline } from "../src/canvas/pipeline/canvasPipeline.js";
import { makeWordStyledTable } from "./fixtures/generalization/wordStyledTable.js";

it("uses the linked Word theme and colour mapping for runs, headers and alternate table rows", async () => {
  const zip = await JSZip.loadAsync(await makeWordStyledTable());
  const edit = async (part: string, from: string, to: string) => {
    const xml = await zip.file(part)!.async("string");
    expect(xml).toContain(from);
    zip.file(part, xml.replace(from, to));
  };
  const theme = await zip.file("word/theme/theme1.xml")!.async("string");
  zip.file("word/theme/alternate.xml", theme.replace("4472C4", "4F81BD").replace("ED7D31", "C0504D"));
  zip.remove("word/theme/theme1.xml");
  await edit("word/_rels/document.xml.rels", "theme/theme1.xml", "theme/alternate.xml");
  await edit("[Content_Types].xml", "theme/theme1.xml", "theme/alternate.xml");
  await edit("word/styles.xml", 'w:fill="245489"', 'w:fill="E000E0" w:themeFill="accent2" w:themeFillShade="BF"');
  await edit("word/styles.xml", 'w:fill="B6DDD3"', 'w:themeFill="accent1" w:themeFillTint="99"');
  await edit("word/styles.xml", 'w:fill="F8F4EC"', 'w:themeFill="accent1"');
  const settings = (await zip.file("word/settings.xml")!.async("string")).replace(/<w:clrSchemeMapping\b[^>]*\/>/g, "");
  zip.file("word/settings.xml", settings.replace("</w:settings>", '<w:clrSchemeMapping w:t1="accent2"/></w:settings>'));
  await edit("word/document.xml", "<w:body>", '<w:body><w:p><w:r><w:rPr><w:color w:val="FF0000" w:themeColor="text1"/></w:rPr>' +
    '<w:t>Mapped ink</w:t></w:r><w:r><w:rPr><w:color w:val="123456" w:themeColor="none"/></w:rPr><w:t>Fallback</w:t></w:r></w:p>');
  const converted = await new CanvasPipeline().convertDocxToHwpx(await zip.generateAsync({ type: "nodebuffer" }));
  const [paragraph, table] = converted.canvasDocument.pages[0].elements;
  expect(paragraph.textRuns!.map(r => r.color)).toEqual(["#C0504D", "#123456"]);
  const rows = table.tableData!.cells;
  expect(rows[1][0].backgroundColor).toBe("#95B3D7");
  expect(rows[2][0].backgroundColor).toBe("#4F81BD");
  expect(rows[2][1].backgroundColor).toBe("#FFD17A");
  // Windows Word rasterises the shaded accent to 94 36 34. Allow one RGB level of HSL rounding.
  const shade = rows[0][0].backgroundColor!;
  for (const [i, channel] of [0x94, 0x36, 0x34].entries()) {
    expect(Math.abs(parseInt(shade.slice(1 + 2 * i, 3 + 2 * i), 16) - channel)).toBeLessThanOrEqual(1);
  }
  const header = await (await JSZip.loadAsync(converted.hwpxBuffer!)).file("Contents/header.xml")!.async("string");
  expect(header).toContain('faceColor="#95B3D7"');
  expect(header).toContain('textColor="#C0504D"');
});
