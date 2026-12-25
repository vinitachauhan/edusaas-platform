import { PDFDocument, type PDFFont, rgb, StandardFonts } from 'pdf-lib';

/** pdf-lib's standard fonts encode WinAnsi only (ADR 0013 §4, as ADR 0009 §6). */
const pdfText = (s: string) => s.replace(/[^\x20-\x7E\xA0-\xFF]/g, '?');

export interface PayslipPdfLine {
  label: string;
  amount: string;
}

export interface PayslipPdfData {
  tenantName: string;
  period: string;
  staff: { name: string; employeeNo: string | null; designation: string | null; branch: string };
  days: { inPeriod: number; payable: string; lop: string };
  earnings: PayslipPdfLine[];
  deductions: PayslipPdfLine[];
  employer: PayslipPdfLine[];
  gross: string;
  totalDeductions: string;
  net: string;
  paidOn: string | null;
  provider: string;
}

/** A one-page A4 payslip, drawn on request from the final figures (ADR 0013 §4). */
export async function renderPayslipPdf(d: PayslipPdfData): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  doc.setTitle(pdfText(`Payslip ${d.period} - ${d.staff.name}`));
  doc.setCreator('EduSaaS');
  doc.setLanguage('en');
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const W = 595.28;
  const H = 841.89;
  const M = 40;
  const page = doc.addPage([W, H]);
  let y = H - M;
  const ink = rgb(0.1, 0.1, 0.12);
  const muted = rgb(0.38, 0.38, 0.42);
  const lineColor = rgb(0.75, 0.75, 0.78);
  const col = (W - 2 * M - 20) / 2;

  const fit = (s: string, f: PDFFont, size: number, width: number) => {
    let t = pdfText(s);
    while (t.length > 1 && f.widthOfTextAtSize(t, size) > width) t = t.slice(0, -2) + '.';
    return t;
  };
  const text = (s: string, x: number, at: number, size = 10, f = font, color = ink, width = col) =>
    page.drawText(fit(s, f, size, width), { x, y: at, size, font: f, color });
  const right = (s: string, xRight: number, at: number, size = 10, f = font) => {
    const t = fit(s, f, size, 120);
    page.drawText(t, {
      x: xRight - f.widthOfTextAtSize(t, size),
      y: at,
      size,
      font: f,
      color: ink,
    });
  };
  const rule = (x1: number, x2: number, at: number) =>
    page.drawLine({
      start: { x: x1, y: at },
      end: { x: x2, y: at },
      thickness: 0.5,
      color: lineColor,
    });

  text(d.tenantName, M, y, 15, bold, ink, W - 2 * M);
  y -= 20;
  text(`Payslip for ${d.period}`, M, y, 11, bold, muted, W - 2 * M);
  y -= 26;
  const facts: [string, string][] = [
    ['Name', d.staff.name],
    ['Employee no.', d.staff.employeeNo ?? '-'],
    ['Designation', d.staff.designation ?? '-'],
    ['Branch', d.staff.branch],
    ['Days in month', String(d.days.inPeriod)],
    ['Days paid', d.days.payable],
    ['Loss-of-pay days', d.days.lop],
  ];
  for (let i = 0; i < facts.length; i++) {
    const [k, v] = facts[i]!;
    const x = i % 2 ? M + col + 20 : M;
    text(`${k}:`, x, y, 9, font, muted, 95);
    text(v, x + 97, y, 10, bold, ink, col - 97);
    if (i % 2 || i === facts.length - 1) y -= 15;
  }
  y -= 12;

  const table = (
    title: string,
    lines: PayslipPdfLine[],
    x: number,
    top: number,
    total?: [string, string],
  ) => {
    let at = top;
    text(title, x, at, 10, bold, muted);
    at -= 6;
    rule(x, x + col, at);
    at -= 14;
    for (const l of lines.slice(0, 30)) {
      text(l.label, x, at, 10, font, ink, col - 110);
      right(l.amount, x + col, at);
      at -= 14;
    }
    if (!lines.length) {
      text('None', x, at, 10, font, muted);
      at -= 14;
    }
    if (total) {
      rule(x, x + col, at + 10);
      text(total[0], x, at - 2, 10, bold);
      right(total[1], x + col, at - 2, 10, bold);
      at -= 18;
    }
    return at;
  };
  const left = table('Earnings', d.earnings, M, y, ['Gross earnings', d.gross]);
  const rightEnd = table('Deductions', d.deductions, M + col + 20, y, [
    'Total deductions',
    d.totalDeductions,
  ]);
  y = Math.min(left, rightEnd) - 16;

  page.drawRectangle({
    x: M,
    y: y - 8,
    width: W - 2 * M,
    height: 26,
    color: rgb(0.94, 0.95, 0.97),
  });
  text('Net pay', M + 10, y, 12, bold);
  right(d.net, W - M - 10, y, 12, bold);
  y -= 40;

  if (d.employer.length) {
    y = table('Paid by the employer (not deducted)', d.employer, M, y) - 10;
  }
  text(d.paidOn ? `Paid on ${d.paidOn}.` : 'Not yet paid.', M, y, 9, font, muted, W - 2 * M);
  y -= 13;
  text(
    `Statutory figures from: ${d.provider}. This is a computer-generated payslip.`,
    M,
    y,
    8,
    font,
    muted,
    W - 2 * M,
  );
  return doc.save();
}
