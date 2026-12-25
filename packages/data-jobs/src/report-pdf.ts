import { PDFDocument, type PDFFont, type PDFPage, rgb, StandardFonts } from 'pdf-lib';

/** pdf-lib's standard fonts encode WinAnsi only (ADR 0011 §12, as ADR 0009 §6). */
const pdfText = (s: string) => s.replace(/[^\x20-\x7E\xA0-\xFF]/g, '?');

export interface TableReport {
  organisation: string;
  title: string;
  /** e.g. "1 Dec 2026 - 24 Dec 2026, Main Branch". */
  subtitle?: string;
  generatedAt: string;
  /** First row is the header. */
  rows: readonly (readonly unknown[])[];
  /** Columns right-aligned (numbers), by index. */
  numeric?: readonly number[];
}

/**
 * A standard report as an A4 landscape table: the header repeats on every page,
 * column widths follow the content, and long cells are cut with a dot so no row
 * spills. Accessible tagging is not available with pdf-lib; the same report is
 * offered as Excel and CSV.
 */
export async function renderTablePdf(r: TableReport): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  doc.setTitle(pdfText(r.title));
  doc.setCreator('EduSaaS');
  doc.setLanguage('en');
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const W = 841.89;
  const H = 595.28;
  const M = 32;
  const SIZE = 8.5;
  const ROW = 14;
  const ink = rgb(0.1, 0.1, 0.12);
  const muted = rgb(0.38, 0.38, 0.42);
  const band = rgb(0.95, 0.95, 0.97);
  const lineColor = rgb(0.75, 0.75, 0.78);

  const cell = (v: unknown) => pdfText(v === null || v === undefined ? '' : String(v));
  const [header = [], ...body] = r.rows.map((row) => row.map(cell));
  const cols = Math.max(1, header.length);
  const numeric = new Set(r.numeric ?? []);

  // Widths: the widest of the header and the first 200 rows, scaled to the page.
  const natural = Array.from({ length: cols }, (_, c) => {
    let w = bold.widthOfTextAtSize(header[c] ?? '', SIZE);
    for (const row of body.slice(0, 200))
      w = Math.max(w, font.widthOfTextAtSize(row[c] ?? '', SIZE));
    return Math.min(Math.max(w + 8, 28), 260);
  });
  const total = natural.reduce((a, b) => a + b, 0);
  const avail = W - 2 * M;
  const widths = natural.map((w) => (total > avail ? (w / total) * avail : w));

  const fit = (s: string, f: PDFFont, width: number) => {
    let t = s;
    while (t.length > 1 && f.widthOfTextAtSize(t, SIZE) > width - 6) t = t.slice(0, -2) + '.';
    return t;
  };

  let page: PDFPage = doc.addPage([W, H]);
  let y = H - M;
  let pageNo = 1;

  const drawRow = (row: readonly string[], f: PDFFont, shade: boolean) => {
    if (shade) page.drawRectangle({ x: M, y: y - 4, width: avail, height: ROW, color: band });
    let x = M;
    for (let c = 0; c < cols; c++) {
      const t = fit(row[c] ?? '', f, widths[c]!);
      const tx = numeric.has(c) ? x + widths[c]! - 3 - f.widthOfTextAtSize(t, SIZE) : x + 3;
      page.drawText(t, { x: tx, y, size: SIZE, font: f, color: ink });
      x += widths[c]!;
    }
    y -= ROW;
  };
  const head = () => {
    page.drawText(fit(r.organisation, bold, avail), { x: M, y, size: 9, font: bold, color: muted });
    y -= 16;
    page.drawText(fit(r.title, bold, avail), { x: M, y, size: 14, font: bold, color: ink });
    y -= 14;
    if (r.subtitle) {
      page.drawText(fit(cell(r.subtitle), font, avail), { x: M, y, size: 9, font, color: muted });
      y -= 14;
    }
    y -= 4;
    drawRow(header, bold, false);
    page.drawLine({
      start: { x: M, y: y + ROW - 4 },
      end: { x: W - M, y: y + ROW - 4 },
      thickness: 0.6,
      color: lineColor,
    });
  };
  const foot = () => {
    const t = `${cell(r.generatedAt)}  -  page ${pageNo}`;
    page.drawText(t, {
      x: W - M - font.widthOfTextAtSize(t, 7.5),
      y: M / 2,
      size: 7.5,
      font,
      color: muted,
    });
  };

  head();
  if (!body.length) page.drawText('No rows.', { x: M + 3, y, size: SIZE, font, color: muted });
  body.forEach((row, i) => {
    if (y < M + ROW) {
      foot();
      page = doc.addPage([W, H]);
      pageNo += 1;
      y = H - M;
      head();
    }
    drawRow(row, font, i % 2 === 1);
  });
  foot();
  return doc.save();
}
