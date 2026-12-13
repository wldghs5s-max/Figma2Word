import JSZip from "jszip";
import { expect, it } from "vitest";
import { CanvasPipeline } from "../src/canvas/pipeline/canvasPipeline.js";

const picture = (kind: string) => '<w:drawing><wp:anchor relativeHeight="15"><wp:positionH relativeFrom="page"><wp:posOffset>381000</wp:posOffset></wp:positionH>' +
  '<wp:positionV relativeFrom="page"><wp:posOffset>635000</wp:posOffset></wp:positionV><wp:extent cx="1778000" cy="762000"/>' +
  '<wp:docPr id="23" name="Approval"/><a:graphic><a:graphicData uri="http://schemas.microsoft.com/office/word/2010/wordprocessingShape">' +
  '<wps:wsp><wps:spPr><a:prstGeom prst="' + kind + '"/><a:solidFill><a:srgbClr val="205099"/></a:solidFill>' +
  '<a:ln w="25400"><a:solidFill><a:srgbClr val="102030"/></a:solidFill></a:ln></wps:spPr>' +
  '<wps:txbx><w:txbxContent><w:p><w:pPr><w:jc w:val="center"/></w:pPr><w:r><w:rPr><w:b/><w:color w:val="FFFFFF"/></w:rPr>' +
  '<w:t>Planned</w:t></w:r></w:p></w:txbxContent></wps:txbx><wps:bodyPr anchor="ctr" lIns="91440"/>' +
  '</wps:wsp></a:graphicData></a:graphic></wp:anchor></w:drawing>';
const fallback = '<w:pict><v:roundrect id="older" arcsize="10923f" style="width:140pt;height:60pt;position:absolute" fillcolor="#205099"/></w:pict>';
const choice = (xml: string) => '<mc:AlternateContent><mc:Choice Requires="wps">' + xml +
  '</mc:Choice><mc:Fallback>' + fallback + '</mc:Fallback></mc:AlternateContent>';

async function convert(xml: string) {
  const pkg = new JSZip().file("word/document.xml", '<w:document><w:body><w:p><w:r>' + xml + '</w:r></w:p></w:body></w:document>');
  return new CanvasPipeline().convertDocxToHwpx(await pkg.generateAsync({ type: "nodebuffer" }));
}

it.each([false, true])("renders a Word shape once with its editable label (compatibility copy: %s)", async withFallback => {
  const src = picture("roundRect");
  const result = await convert(withFallback ? choice(src) : src);
  const elements = result.canvasDocument.pages[0].elements;
  expect(elements).toHaveLength(1);
  expect(elements[0]).toMatchObject({ type: "card", bounds: { x: 30, y: 50, width: 140, height: 60 },
    style: { fillColor: "#205099", strokeColor: "#102030", strokeWidth: 2 }, verticalAlign: "center",
    paragraphAlign: "center", textRuns: [{ text: "Planned", color: "#FFFFFF", fontWeight: 700 }] });
  expect(elements[0].style.cornerRadius).toBeCloseTo(10);
  const section = await (await JSZip.loadAsync(result.hwpxBuffer!)).file("Contents/section0.xml")!.async("string");
  expect(section.match(/<hp:rect\b/g)).toHaveLength(1);
  expect(section).toContain('<hp:t>Planned</hp:t>');
});

it("uses the compatibility shape for unsupported geometry and decodes Word fixed-point corner radii", async () => {
  for (const input of [choice(picture("cloud")), fallback, fallback.replace("10923f", "16.667%")]) {
    const elements = (await convert(input)).canvasDocument.pages[0].elements;
    expect(elements).toHaveLength(1);
    expect(elements[0].id).toBe("older");
    expect(elements[0].style.cornerRadius).toBeCloseTo(10);
  }
});

it.each([false, true])("decodes native and fallback names once, including numeric character references (native=%s)", async native => {
  const encoded = "결재 &#38; A &quot;x&quot; &#x1F4DD; &amp;lt;";
  const xml = native ? picture("rect").replace("Approval", encoded)
    : fallback.replace('id="older"', 'id="old&amp;id" name="' + encoded + '"');
  const result = await convert(xml);
  const [element] = result.canvasDocument.pages[0].elements;
  expect(element.name).toBe('결재 & A "x" 📝 &lt;');
  if (!native) expect(element.id).toBe("old&id");
});
