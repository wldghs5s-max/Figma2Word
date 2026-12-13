import JSZip from "jszip";
import { expect, it } from "vitest";
import { CanvasPipeline } from "../src/canvas/pipeline/canvasPipeline.js";

const run = (content: string, props = "") =>
  "<w:r>" + (props ? "<w:rPr>" + props + "</w:rPr>" : "") + content + "</w:r>";
const text = (value: string, props = "") => run("<w:t>" + value + "</w:t>", props);
const paragraph = (xml: string, props = "") =>
  '<w:p><w:pPr><w:spacing w:lineRule="exact" w:line="320"/>' + props + "</w:pPr>" + xml + "</w:p>";
const row = (xml: string, props = "") => "<w:tr>" + props + "<w:tc>" + xml + "</w:tc></w:tr>";
const table = (rows: string) => '<w:tbl><w:tblGrid><w:gridCol w:w="4800"/></w:tblGrid>' + rows + "</w:tbl>";
const styles = '<w:styles><w:style w:type="character" w:styleId="Secret"><w:rPr><w:vanish/></w:rPr></w:style>' +
  '<w:style w:type="character" w:styleId="Child"><w:basedOn w:val="Secret"/></w:style>' +
  '<w:style w:type="paragraph" w:styleId="Draft"><w:rPr><w:vanish/></w:rPr></w:style></w:styles>';

async function read(body: string, story = "", styleXml = styles) {
  const pkg = new JSZip();
  const refs = story ? '<w:headerReference w:type="default" r:id="h"/><w:footerReference w:type="default" r:id="f"/>' : "";
  const section = "<w:sectPr>" + refs + '<w:pgSz w:w="9000" w:h="8000"/><w:pgMar w:top="800" w:bottom="800" ' +
    'w:left="500" w:right="500" w:header="180" w:footer="180"/></w:sectPr>';
  pkg.file("word/document.xml", "<w:document><w:body>" + body + section + "</w:body></w:document>");
  pkg.file("word/styles.xml", styleXml);
  if (story) {
    pkg.file("word/header1.xml", "<w:hdr>" + story + "</w:hdr>");
    pkg.file("word/footer1.xml", "<w:ftr>" + story + "</w:ftr>");
    const rel = (id: string, type: string) => '<Relationship Id="' + id + '" Target="' + type +
      '1.xml" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/' + type + '"/>';
    pkg.file("word/_rels/document.xml.rels", "<Relationships>" + rel("h", "header") + rel("f", "footer") + "</Relationships>");
  }
  const result = await new CanvasPipeline().convertDocxToHwpx(await pkg.generateAsync({ type: "nodebuffer" }));
  const zip = await JSZip.loadAsync(result.hwpxBuffer!);
  const xml = await zip.file("Contents/section0.xml")!.async("string");
  const pages = result.canvasDocument.pages;
  return {
    text: [...xml.matchAll(/<hp:t>([^<]*)<\/hp:t>/g)].map(m => m[1]).join(""),
    layout: pages.map(p => p.elements.map(e => [e.type, e.bounds, e.wordStory])),
  };
}

const hidden = '<w:t>Discard</w:t><w:br/>';
const pageBreak = '<w:br w:type="page"/>';
const secret = '<w:rStyle w:val="Child"/>';
const wrap = (kind: string, content: string) => '<w:' + kind + ' w:id="2">' + content + '</w:' + kind + '>';

it.each([" ", "\t", "\r\n"])("honors XML end tags with trailing whitespace %j", async space => {
  const visible = text("Keep > 0");
  const item = paragraph(visible + text("Private", secret));
  const spaced = item.replace(/<\/w:(t|rPr|pPr|r)>/g, "</w:$1" + space + ">");
  const expected = paragraph(visible);
  expect(await read(spaced + table(row(spaced)), spaced))
    .toEqual(await read(expected + table(row(expected)), expected));
});

it.each(['"', "'"])("recognizes greater-than signs inside %s-quoted style attributes", async quote => {
  const definitions = styles.replace('Id="Secret"', "Id=" + quote + "A>B>C" + quote)
    .replace('val="Secret"', 'val="A&gt;B&gt;C"');
  const item = paragraph(text("A > B") + text("Private", secret));
  const expected = paragraph(text("A &gt; B"));
  expect(await read(item + table(row(item)), item, definitions))
    .toEqual(await read(expected + table(row(expected)), expected));
});

it.each(["<!-- note -->", "<?note flag?>"])("ignores %s before visibility and row properties", async note => {
  const props = text("Private", secret).replace("<w:r>", "<w:r>" + note);
  const item = paragraph(text("Shown") + props);
  const removed = "<w:tr>" + note + "<w:trPr><w:del/></w:trPr><w:tc>" + paragraph(text("Old")) + "</w:tc></w:tr>";
  const visible = paragraph(text("Shown"));
  expect(await read(item + table(removed + row(item)), item))
    .toEqual(await read(visible + table(row(visible)), visible));
});

it("does not treat commented styles, runs or page breaks as live Word content", async () => {
  const marked = styles.replace("<w:vanish/>", '<!-- <w:vanish w:val="0"/> --><w:vanish/>');
  const comment = "<!-- " + text("Example") + run(pageBreak) + " -->";
  const body = paragraph(text("Start") + comment + text("Private", secret) + text("End"));
  expect(await read(body, "", marked)).toEqual(await read(paragraph(text("Start") + text("End"))));
});

it("keeps markup inside CDATA as literal text while joining adjacent text", async () => {
  const xml = "A<![CDATA[<!-- note --><?note x?> &amp; <w:vanish/>]]><!-- skip -->B";
  const literal = "A&lt;!-- note --&gt;&lt;?note x?&gt; &amp;amp; &lt;w:vanish/&gt;B";
  const reference = await read(paragraph(text(literal)));
  expect(reference.text).toContain("note");
  expect(await read(paragraph(text(xml)))).toEqual(reference);
});

it.each([
  ["character style reference", styles, '<w:rStyle w:val="&#x43;hild"/>'],
  ["style definition", styles.replace('Id="Child"', 'Id="&#67;hild"'), secret],
  ["parent style", styles.replace('val="Secret"', 'val="&#83;ecret"'), secret],
])("resolves XML character references in a %s before applying visibility", async (_, definitions, props) => {
  const item = paragraph(text("A") + text("Private", props) + text("B"));
  const plain = paragraph(text("A") + text("B"));
  expect(await read(item + table(row(item)), item, definitions))
    .toEqual(await read(plain + table(row(plain)), plain));
});

it("decodes toggle values once without interpreting escaped numeric references as style IDs", async () => {
  const literal = '<w:rStyle w:val="&amp;#67;hild"/>';
  const content = text("A", literal) + text("B", secret + '<w:vanish w:val="&#111;ff"/>') +
    text("C", '<w:vanish w:val="&#x30;"/>');
  expect((await read(paragraph(content))).text).toBe("ABC");
});

it.each(["paragraph", "character"])("isolates an empty default style from the following hidden %s style", async type => {
  const empty = '<w:style w:default="1" w:type="paragraph" w:styleId="Base" ';
  const fallback = '<w:style w:type="' + type + '" w:styleId="Private"><w:rPr><w:vanish/></w:rPr></w:style>';
  const sheet = (close: string) => "<w:styles>" + empty + close + fallback + "</w:styles>";
  const marked = type === "paragraph" ? paragraph(text("Draft"), '<w:pStyle w:val="Private"/>') :
    paragraph(text("Draft", '<w:rStyle w:val="Private"/>'));
  const block = paragraph(text("Public")) + marked;
  const body = block + table(row(block));
  const expected = await read(body, block, sheet("></w:style>"));
  expect(expected.text).toBe("Public".repeat(4));
  expect(await read(body, block, sheet("/>"))).toEqual(expected);
});

it("keeps an inherited page break after consecutive empty styles", async () => {
  const sheet = '<w:styles><w:style w:styleId="A" w:type="paragraph"/><w:style w:type="character" w:styleId="B"/>' +
    '<w:style w:type="paragraph" w:styleId="Chapter"><w:pPr><w:pageBreakBefore/></w:pPr></w:style>' +
    '<w:style w:type="paragraph" w:styleId="Title"><w:basedOn w:val="Chapter"/></w:style></w:styles>';
  const item = paragraph(text("First")) + paragraph(text("Second"), '<w:pStyle w:val="Title"/>');
  const result = await read(item, "", sheet);
  expect(result.text).toBe("FirstSecond");
  expect(result.layout.map(page => page.length)).toEqual([1, 1]);
});

it.each([
  ["hidden run", run(hidden, "<w:vanish/>")],
  ["inherited character style", run(hidden, secret)],
  ["hidden page break", run(pageBreak, '<w:vanish w:val="on"/>')],
  ["tracked deletion", wrap("del", run("<w:delText>Old</w:delText><w:cr/>"))],
  ["deleted page break", wrap("del", run(pageBreak))],
  ["moved source", wrap("moveFrom", run(hidden))],
  ["nested changes", wrap("moveFrom", wrap("del", run(pageBreak)) + text("Old"))],
])("removes %s before measuring stories, tables and the body", async (_, omitted) => {
  const convert = (middle: string) => {
    const item = paragraph(text("가") + middle + text("나"));
    return read(item + table(row(item)) + paragraph(text("End")), item);
  };
  const control = await convert("");
  expect(control.text.match(/가나/g)).toHaveLength(4);
  expect(await convert(omitted)).toEqual(control);
});

it("keeps inserted and moved-to material and direct visibility overrides", async () => {
  const content = wrap("ins", text("A")) + wrap("moveTo", text("B")) +
    text("C", secret + '<w:vanish w:val="off"/>') + text("D", '<w:vanish w:val="0"/>');
  expect((await read(paragraph(content))).text).toBe("ABCD");
});

it("honors a paragraph style without applying paragraph-mark properties to its text", async () => {
  const draft = paragraph(text("Old") + text("New", '<w:vanish w:val="false"/>'), '<w:pStyle w:val="Draft"/>');
  const marked = paragraph(text("Shown"), '<w:rPr><w:vanish/><w:del w:id="3"/></w:rPr>');
  expect((await read(draft + marked)).text).toBe("NewShown");
});

it("discards an old formatting snapshot without hiding its current run", async () => {
  const prev = wrap("rPrChange", "<w:rPr><w:vanish/></w:rPr>");
  const result = await read(paragraph(text("Live", prev) + text("Gone", "<w:vanish/>" + prev)));
  expect(result.text).toBe("Live");
});

it.each(["body", "running"])("uses the first surviving row for conditional hidden text in %s tables", async where => {
  const rule = '<w:style w:type="table" w:styleId="Base"><w:tblStylePr w:type="firstRow">' +
    '<w:rPr><w:vanish/></w:rPr></w:tblStylePr></w:style>' +
    '<w:style w:type="table" w:styleId="Grid"><w:basedOn w:val="Base"/></w:style>';
  const custom = styles.replace("</w:styles>", rule + "</w:styles>");
  const removed = row(paragraph(text("Old")), '<w:trPr><w:del w:id="7"/></w:trPr>');
  const sample = (extra: string) => {
    const head = row(paragraph(extra + text("Head", '<w:vanish w:val="0"/>')));
    const grid = table(removed + head + row(paragraph(text("Data")))).replace("<w:tbl>",
      '<w:tbl><w:tblPr><w:tblStyle w:val="Grid"/><w:tblLook w:firstRow="1"/></w:tblPr>');
    return read((where === "body" ? grid : "") + paragraph(text("End")), where === "running" ? grid : "", custom);
  };
  const control = await sample("");
  expect(control.text).toContain("HeadData");
  expect(await sample(run(hidden + hidden))).toEqual(control);
});

it("respects paragraph and character visibility overrides in a hidden table", async () => {
  const props = '<w:rPr><w:vanish w:val="0"/></w:rPr>';
  const custom = styles.replace("</w:styles>",
    '<w:style w:type="table" w:default="1" w:styleId="Grid"><w:rPr><w:vanish/></w:rPr></w:style>' +
    '<w:style w:type="paragraph" w:styleId="Open">' + props + '</w:style>' +
    '<w:style w:type="character" w:styleId="Public">' + props + '</w:style></w:styles>');
  const content = paragraph(text("Discard") + text("Keep", '<w:rStyle w:val="Public"/>')) +
    paragraph(text("Visible") + text("Discard", secret), '<w:pStyle w:val="Open"/>');
  expect((await read(table(row(content)) + paragraph(text("End")), "", custom)).text).toBe("KeepVisibleEnd");
});

it.each([true, false])("keeps the table's visibility for headings when document hiding is %s", async hidden => {
  const visibility = (on: boolean) => '<w:rPr><w:vanish w:val="' + (on ? 1 : 0) + '"/></w:rPr>';
  const custom = '<w:styles><w:docDefaults><w:rPrDefault>' + visibility(hidden) + '</w:rPrDefault></w:docDefaults>' +
    '<w:style w:type="table" w:default="1" w:styleId="Grid">' + visibility(!hidden) + '</w:style>' +
    '<w:style w:type="paragraph" w:styleId="Heading1"><w:rPr><w:b w:val="0"/></w:rPr></w:style></w:styles>';
  const heading = '<w:pStyle w:val="Heading1"/>';
  const body = paragraph(text("Body"), heading);
  const cell = paragraph(text("Cell") + text("Keep", '<w:vanish w:val="0"/>'), heading);
  const result = await read(body + table(row(cell)), "", custom);
  expect(result.text).toBe(hidden ? "CellKeep" : "BodyKeep");
});

it.each([true, false])("isolates a style's run properties from nested paragraph mark hiding (%s)", async hide => {
  // Treat a misplaced paragraph mark in style pPr as unrelated to the run style.
  const mark = '<w:rPr><w:vanish w:val="' + (hide ? 0 : 1) + '"/><w:sz w:val="60"/></w:rPr>';
  const run = '<w:rPr><w:vanish w:val="' + (hide ? 1 : 0) + '"/><w:sz w:val="24"/></w:rPr>';
  const style = (nested: string) => '<w:styles><w:style w:type="paragraph" w:styleId="Base">' +
    '<w:pPr>' + nested + '</w:pPr>' + run + '</w:style>' +
    '<w:style w:type="paragraph" w:styleId="Child"><w:basedOn w:val="Base"/></w:style></w:styles>';
  const item = paragraph(text("Label") + text("Keep", '<w:vanish w:val="0"/>'), '<w:pStyle w:val="Child"/>');
  const body = item + table(row(item));
  const result = await read(body, item, style(mark));
  expect(result.text.includes("Label")).toBe(!hide);
  expect(result.text).toContain("Keep");
  expect(result).toEqual(await read(body, item, style("")));
});

it("keeps empty document run defaults separate from paragraph mark properties", async () => {
  const styles = (props: string) => '<w:styles><w:docDefaults><w:rPrDefault>' + props + '</w:rPrDefault>' +
    '<w:pPrDefault><w:pPr><w:rPr><w:vanish/></w:rPr></w:pPr></w:pPrDefault></w:docDefaults></w:styles>';
  const item = paragraph(text("Text"));
  for (const empty of ["", "<w:rPr/>", "<w:rPr></w:rPr>"]) {
    expect((await read(item + table(row(item)), "", styles(empty))).text).toBe("TextText");
  }
});

it("lets table formatting restore text hidden by document defaults without affecting the body", async () => {
  const custom = '<w:styles><w:docDefaults><w:rPrDefault><w:rPr><w:vanish/></w:rPr></w:rPrDefault></w:docDefaults>' +
    '<w:style w:type="table" w:default="1" w:styleId="Grid"><w:rPr><w:vanish w:val="off"/></w:rPr></w:style></w:styles>';
  const content = paragraph(text("Cell") + text("Discard", "<w:vanish/>"));
  const body = paragraph(text("Before")) + table(row(content)) + paragraph(text("After"));
  expect((await read(body, "", custom)).text).toBe("Cell");
});

it("retains hidden document defaults when nested rows are flattened into the outer cell", async () => {
  const defaults = '<w:styles><w:docDefaults><w:rPrDefault><w:rPr><w:vanish/></w:rPr></w:rPrDefault></w:docDefaults></w:styles>';
  const inner = table(row(paragraph(text("Discard") + text("Keep", '<w:vanish w:val="0"/>'))));
  expect((await read(table(row(inner + paragraph(text("Outer")))), "", defaults)).text).toBe("Keep");
});

const tableVisibility = (hide: boolean) => '<w:styles>' +
  (hide ? '<w:docDefaults><w:rPrDefault><w:rPr><w:vanish/></w:rPr></w:rPrDefault></w:docDefaults>' : "") +
  '<w:style w:type="table" w:styleId="Hide"><w:rPr><w:vanish/></w:rPr></w:style>' +
  '<w:style w:type="table" w:styleId="Show"><w:rPr><w:vanish w:val="0"/></w:rPr></w:style></w:styles>';
const styledTable = (body: string, id: string) => table(row(body))
  .replace("<w:tbl>", '<w:tbl><w:tblPr><w:tblStyle w:val="' + id + '"/></w:tblPr>');

it.each([false, true])("filters tables in a text box before flattening paragraphs (hidden default %s)", async hide => {
  const show = '<w:vanish w:val="0"/>';
  const content = table(row(paragraph(text("Default")))) +
    styledTable(paragraph(text("Discard")), "Hide") + styledTable(paragraph(text("Open")), "Show");
  const shape = '<w:pict><v:rect id="box" style="position:absolute;width:180pt;height:105pt"><v:textbox>' +
    '<w:txbxContent>' + content + paragraph(text("End", show)) + '</w:txbxContent></v:textbox></v:rect></w:pict>';
  expect((await read(paragraph(run(shape, show)), "", tableVisibility(hide))).text).toBe(hide ? "OpenEnd" : "DefaultOpenEnd");
});

it.each(["Hide", "Show"])("resolves a nested table independently of its %s parent cell", async outer => {
  const inner = styledTable(paragraph(text("Inner")), outer === "Hide" ? "Show" : "Hide");
  const content = styledTable(paragraph(text("Before")) + inner + paragraph(text("After")), outer);
  for (const hide of [false, true]) {
    const result = await read(content, "", tableVisibility(hide));
    expect(result.text).toBe(outer === "Hide" ? "Inner" : "BeforeAfter");
  }
});

it("removes a deleted row, retaining an inserted row and the current cell text", async () => {
  const current = row(paragraph(text("Current")), '<w:trPr><w:ins w:id="6"/></w:trPr>');
  const removed = row(paragraph(text("Old")), '<w:trPr><w:del w:id="7"/></w:trPr>');
  expect(await read(table(removed + current) + paragraph(text("End"))))
    .toEqual(await read(table(current) + paragraph(text("End"))));
});

it("does not remove a VML container with a hidden run inside its textbox", async () => {
  const label = paragraph(text("Keep") + run(hidden, "<w:vanish/>") + text("Box"));
  const shape = '<w:pict><v:rect id="box" style="position:absolute;width:120pt;height:35pt"><v:textbox>' +
    '<w:txbxContent>' + label + '</w:txbxContent></v:textbox></v:rect></w:pict>';
  expect((await read(paragraph(run(shape)))).text).toBe("KeepBox");
});

it("ignores an earlier page break and paragraph spacing stored in formatting history", async () => {
  const old = wrap("pPrChange", '<w:pPr><w:pageBreakBefore/><w:spacing w:before="960"/></w:pPr>');
  const intro = paragraph(text("Start"));
  expect(await read(intro + paragraph(text("Next"), old))).toEqual(await read(intro + paragraph(text("Next"))));
});

it("excludes hidden and deleted drawings without dropping their neighboring text", async () => {
  const shape = '<w:pict><v:rect id="old" style="position:absolute;width:90pt;height:10pt"/></w:pict>';
  const live = paragraph(text("Keep"));
  for (const removed of [run(shape, "<w:vanish/>"), wrap("del", run(shape))]) {
    expect(await read(paragraph(removed + text("Keep")))).toEqual(await read(live));
  }
});

it("keeps the visible run after a deletion marker in paragraph properties", async () => {
  const marker = '<w:rPr><w:del w:id="9"/></w:rPr>';
  const content = '<w:moveFromRangeStart w:id="4"/>' + text("Live") + '<w:moveFromRangeEnd w:id="4"/>';
  expect((await read(paragraph(content, marker) + paragraph(text("Next")))).text).toBe("LiveNext");
});

it.each(["body", "running"])("applies last-column visibility to a legacy merge in the %s story", async where => {
  const custom = styles.replace("</w:styles>", '<w:style w:type="table" w:styleId="Grid">' +
    '<w:tblStylePr w:type="lastCol"><w:rPr><w:vanish/></w:rPr></w:tblStylePr></w:style></w:styles>');
  const sample = (legacy: boolean) => {
    const label = paragraph(text("Discard") + text("Keep", '<w:vanish w:val="0"/>'));
    const grid = '<w:tbl><w:tblPr><w:tblStyle w:val="Grid"/><w:tblLook w:lastColumn="1"/></w:tblPr>' +
      '<w:tblGrid><w:gridCol w:w="1800"/><w:gridCol w:w="3000"/></w:tblGrid><w:tr><w:tc><w:tcPr>' +
      (legacy ? '<w:hMerge w:val="restart"/>' : '<w:gridSpan w:val="2"/>') + '</w:tcPr>' + label + '</w:tc>' +
      (legacy ? '<w:tc><w:tcPr><w:hMerge/></w:tcPr><w:p/></w:tc>' : "") + "</w:tr></w:tbl>";
    return read((where === "body" ? grid : "") + paragraph(text("End")), where === "running" ? grid : "", custom);
  };
  const control = await sample(false);
  expect(control.text).toContain("Keep");
  expect(control.text).not.toContain("Discard");
  expect(await sample(true)).toEqual(control);
});

it.each(["direct", "character", "column"])("keeps the merge span consistent after %s hiding in a continuation", async source => {
  const custom = styles.replace("</w:styles>", '<w:style w:type="table" w:styleId="Grid">' +
    '<w:tblStylePr w:type="lastCol"><w:rPr><w:vanish/></w:rPr></w:tblStylePr></w:style></w:styles>');
  const sample = (content: string) => {
    const grid = '<w:tbl><w:tblPr><w:tblStyle w:val="Grid"/><w:tblLook w:lastColumn="1"/></w:tblPr>' +
      '<w:tblGrid><w:gridCol w:w="1800"/><w:gridCol w:w="3000"/></w:tblGrid><w:tr>' +
      '<w:tc><w:tcPr><w:hMerge w:val="restart"/></w:tcPr>' +
      paragraph(text("Discard") + text("Keep", '<w:vanish w:val="0"/>')) +
      '</w:tc><w:tc><w:tcPr><w:hMerge/></w:tcPr><w:p>' + content + '</w:p></w:tc></w:tr></w:tbl>';
    return read(grid + paragraph(text("End")), grid, custom);
  };
  const props = source === "direct" ? "<w:vanish/>" : source === "character" ? secret : "";
  const control = await sample("");
  expect(control.text).toBe("KeepKeepEndKeep");
  expect(await sample(text("Hidden", props))).toEqual(control);
  const visible = await sample(text("Shown", '<w:vanish w:val="0"/>'));
  expect(visible.text).toContain("DiscardKeepShown");
});
