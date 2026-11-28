import { Document, Packer, Paragraph, Table, TableCell, TableRow, TextRun, WidthType } from "docx";
import JSZip from "jszip";

/** All colours are explicit RGB so the same sample can be checked in a viewer. */
export async function makeWordStyledTable(look = '<w:tblLook w:val="0420"/>'): Promise<Buffer> {
  const rows = Array.from({ length: 5 }, (_, r) => new TableRow({
    children: Array.from({ length: 3 }, (_, c) => new TableCell({
      shading: r === 2 && c === 1 ? { fill: "FFD17A" } : undefined,
      children: [new Paragraph({ children: [new TextRun({
        text: ["Item", "Hours", "Amount"][c] + " " + (r + 1),
        bold: r === 0 && c === 2 ? false : undefined,
      })] })],
    })),
  }));
  const table = new Table({ rows, style: "Estimate", columnWidths: [2200, 2200, 2200],
    width: { size: 6600, type: WidthType.DXA } });
  const zip = await JSZip.loadAsync(await Packer.toBuffer(new Document({ sections: [{ children: [table] }] })));
  const fill = (hex: string) => '<w:tcPr><w:shd w:val="clear" w:fill="' + hex + '"/></w:tcPr>';
  const rule = (type: string, props: string) => '<w:tblStylePr w:type="' + type + '">' + props + '</w:tblStylePr>';
  const styles = '<w:style w:type="table" w:styleId="EstimateBase"><w:name w:val="Estimate Base"/>' +
    '<w:tblPr><w:tblStyleRowBandSize w:val="1"/></w:tblPr>' + fill("F8F4EC") + rule("band1Horz", fill("B6DDD3")) +
    rule("firstRow", '<w:rPr><w:b/><w:color w:val="FFFFFF"/></w:rPr>' + fill("113355")) + '</w:style>' +
    '<w:style w:type="table" w:styleId="Estimate"><w:name w:val="Estimate"/><w:basedOn w:val="EstimateBase"/>' +
    rule("firstRow", fill("245489")) + '</w:style>';
  const original = await zip.file("word/styles.xml")!.async("string");
  zip.file("word/styles.xml", original.replace("</w:styles>", styles + "</w:styles>"));
  const doc = await zip.file("word/document.xml")!.async("string");
  zip.file("word/document.xml", doc.replace(/<w:tblLook\b[^>]*\/>/g, "").replace("</w:tblPr>", look + "</w:tblPr>"));
  return zip.generateAsync({ type: "nodebuffer" });
}
