import { describe, it, expect } from 'vitest';
import { FigmaCanvasParser } from '../src/canvas/parser/figmaCanvasParser.js';
import { DocxCanvasRenderer } from '../src/canvas/renderer/docxCanvasRenderer.js';
import { HwpxCanvasRenderer } from '../src/canvas/renderer/hwpxCanvasRenderer.js';
import JSZip from 'jszip';

export function createSyntheticPopupFigmaDoc(bgMode: 'background' | 'backgroundColor' | 'fills') {
  const popupNode: any = {
    id: 'popup_dialog_01',
    name: 'Popup Dialog',
    type: 'FRAME',
    absoluteBoundingBox: { x: 100, y: 100, width: 300, height: 200 },
    cornerRadius: 8,
    children: [
      {
        id: 'popup_title_01',
        name: 'Popup Title',
        type: 'TEXT',
        absoluteBoundingBox: { x: 120, y: 120, width: 200, height: 24 },
        characters: 'Popup Dialog Title',
        fills: [{ type: 'SOLID', color: { r: 0.1, g: 0.15, b: 0.2, a: 1 } }],
        style: { fontFamily: 'Inter', fontSize: 16, fontWeight: 700 },
      },
      {
        id: 'popup_btn_01',
        name: 'Confirm Button',
        type: 'FRAME',
        absoluteBoundingBox: { x: 120, y: 220, width: 100, height: 36 },
        cornerRadius: 6,
        fills: [{ type: 'SOLID', color: { r: 0.2, g: 0.5, b: 0.9, a: 1 } }],
        children: [
          {
            id: 'popup_btn_text_01',
            name: 'Confirm',
            type: 'TEXT',
            absoluteBoundingBox: { x: 140, y: 230, width: 60, height: 16 },
            characters: 'Confirm',
            fills: [{ type: 'SOLID', color: { r: 1, g: 1, b: 1, a: 1 } }],
            style: { fontFamily: 'Inter', fontSize: 13, fontWeight: 600 },
          },
        ],
      },
    ],
  };

  if (bgMode === 'background') {
    popupNode.fills = [];
    popupNode.background = [
      {
        type: 'SOLID',
        visible: true,
        color: { r: 1, g: 1, b: 1, a: 1 },
      },
    ];
  } else if (bgMode === 'backgroundColor') {
    popupNode.fills = [];
    popupNode.backgroundColor = { r: 1, g: 1, b: 1, a: 1 };
  } else {
    popupNode.fills = [{ type: 'SOLID', color: { r: 1, g: 1, b: 1, a: 1 } }];
  }

  return {
    document: {
      id: '0:0',
      name: 'Document',
      type: 'DOCUMENT',
      children: [
        {
          id: '0:1',
          name: 'Canvas',
          type: 'CANVAS',
          children: [
            {
              id: 'page_root',
              name: 'Page Root',
              type: 'FRAME',
              absoluteBoundingBox: { x: 0, y: 0, width: 800, height: 600 },
              children: [
                {
                  id: 'bg_card_01',
                  name: 'Background Card',
                  type: 'FRAME',
                  absoluteBoundingBox: { x: 50, y: 50, width: 400, height: 300 },
                  fills: [{ type: 'SOLID', color: { r: 0.88, g: 0.91, b: 0.94, a: 1 } }],
                  children: [
                    {
                      id: 'bg_text_01',
                      name: 'Background Text',
                      type: 'TEXT',
                      absoluteBoundingBox: { x: 70, y: 70, width: 250, height: 20 },
                      characters: 'Underlying Content Should Be Obscured',
                      fills: [{ type: 'SOLID', color: { r: 0.2, g: 0.2, b: 0.2, a: 1 } }],
                      style: { fontFamily: 'Inter', fontSize: 14, fontWeight: 400 },
                    },
                  ],
                },
                popupNode,
              ],
            },
          ],
        },
      ],
    },
  };
}

describe('Popup/Dropdown Background Obscuration Defect Regression Suite', () => {
  it('Clause 1 & 2: opaque popup background obscures behind content and popup title/btn remain in front (background mode)', async () => {
    const figmaDoc = createSyntheticPopupFigmaDoc('background');
    const parser = new FigmaCanvasParser({ scalePolicy: '1:1' });
    const canvas = parser.parse(figmaDoc as any);

    const bgCard = canvas.pages[0].elements.find(e => e.id === 'bg_card_01');
    const bgText = canvas.pages[0].elements.find(e => e.id === 'bg_text_01');
    const popupCard = canvas.pages[0].elements.find(e => e.id === 'popup_dialog_01');
    const popupTitle = canvas.pages[0].elements.find(e => e.id === 'popup_title_01');
    const popupBtn = canvas.pages[0].elements.find(e => e.id === 'popup_btn_01');

    // Canvas IR assertions
    expect(popupCard).toBeDefined();
    expect(popupCard!.style.fillColor).toBe('#FFFFFF');
    expect(popupCard!.style.fillOpacity).toBe(1.0);
    expect(popupCard!.zIndex).toBeGreaterThan(bgText!.zIndex);
    expect(popupCard!.zIndex).toBeLessThan(popupTitle!.zIndex);
    expect(popupBtn!.zIndex).toBeGreaterThan(popupCard!.zIndex);

    // DOCX XML assertions
    const docxRenderer = new DocxCanvasRenderer();
    const docxBuf = await docxRenderer.renderToBuffer(canvas);
    const zip = await JSZip.loadAsync(docxBuf);
    const docXml = await zip.file('word/document.xml')?.async('text') ?? '';

    expect(docXml).toContain('alt="popup_dialog_01"');
    expect(docXml).toContain('fillcolor="#FFFFFF"');
    expect(docXml).toContain('filled="t"');
    expect(docXml).toContain(`z-index:${popupCard!.zIndex}`);

    // HWPX rendering assertions
    const hwpxRenderer = new HwpxCanvasRenderer();
    const hwpxBuf = await hwpxRenderer.renderToBuffer(canvas);
    expect(hwpxBuf.length).toBeGreaterThan(100);
  });

  it('Clause 1 & 2: opaque popup background obscures behind content (backgroundColor mode)', async () => {
    const figmaDoc = createSyntheticPopupFigmaDoc('backgroundColor');
    const parser = new FigmaCanvasParser({ scalePolicy: '1:1' });
    const canvas = parser.parse(figmaDoc as any);

    const popupCard = canvas.pages[0].elements.find(e => e.id === 'popup_dialog_01');
    const bgText = canvas.pages[0].elements.find(e => e.id === 'bg_text_01');
    const popupTitle = canvas.pages[0].elements.find(e => e.id === 'popup_title_01');

    expect(popupCard).toBeDefined();
    expect(popupCard!.style.fillColor).toBe('#FFFFFF');
    expect(popupCard!.zIndex).toBeGreaterThan(bgText!.zIndex);
    expect(popupCard!.zIndex).toBeLessThan(popupTitle!.zIndex);

    // Verify DOCX contains the rendered popup card
    const docxRenderer = new DocxCanvasRenderer();
    const docxBuf = await docxRenderer.renderToBuffer(canvas);
    const zip = await JSZip.loadAsync(docxBuf);
    const docXml = await zip.file('word/document.xml')?.async('text') ?? '';

    expect(docXml).toContain('alt="popup_dialog_01"');
    expect(docXml).toContain('fillcolor="#FFFFFF"');
  });

  it('preserves text node container transparency when gradient fill is present on text', () => {
    const textNodeWithGradient: any = {
      document: {
        id: '0:0',
        name: 'Document',
        type: 'DOCUMENT',
        children: [
          {
            id: '0:1',
            name: 'Canvas',
            type: 'CANVAS',
            children: [
              {
                id: 'root',
                name: 'Root',
                type: 'FRAME',
                absoluteBoundingBox: { x: 0, y: 0, width: 400, height: 300 },
                children: [
                  {
                    id: 'gradient_text',
                    name: 'Gradient Text',
                    type: 'TEXT',
                    absoluteBoundingBox: { x: 50, y: 50, width: 200, height: 30 },
                    characters: 'Gradient Title',
                    fills: [
                      {
                        type: 'GRADIENT_LINEAR',
                        visible: true,
                        gradientStops: [
                          { color: { r: 1, g: 0, b: 0, a: 1 }, position: 0 },
                          { color: { r: 0, g: 0, b: 1, a: 1 }, position: 1 },
                        ],
                      },
                    ],
                    style: { fontFamily: 'Inter', fontSize: 16 },
                  },
                ],
              },
            ],
          },
        ],
      },
    };

    const parser = new FigmaCanvasParser({ scalePolicy: '1:1' });
    const canvas = parser.parse(textNodeWithGradient as any);
    const textElem = canvas.pages[0].elements.find(e => e.id === 'gradient_text');

    expect(textElem).toBeDefined();
    // Text container itself must NOT have a gradient or fillColor background
    expect(textElem!.style.gradient).toBeUndefined();
    expect(textElem!.style.fillColor).toBeUndefined();
  });
});
