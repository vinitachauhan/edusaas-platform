import { PDFDocument, type PDFFont, rgb, StandardFonts } from 'pdf-lib';

/** pdf-lib's standard fonts encode WinAnsi only (ADR 0010 §4, as ADR 0009 §6). */
const pdfText = (s: string) => s.replace(/[^\x20-\x7E\xA0-\xFF]/g, '?');

export interface ReceiptLine {
  label: string;
  amount: string;
}

export interface ReceiptData {
  tenantName: string;
  receiptNo: string;
  paidOn: string;
  student: { name: string; admissionNo: string | null; groupName: string };
  method: string;
  reference: string | null;
  lines: ReceiptLine[];
  total: string;
  advance: string | null;
  status: string | null;
  issuedBy: string | null;
}

/** A one-page A5 fee receipt, drawn on request (ADR 0010 §4). */
export async function renderReceipt(d: ReceiptData): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  doc.setTitle(pdfText(`Receipt ${d.receiptNo}`));
  doc.setCreator('EduSaaS');
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const W = 419.53;
  const H = 595.28;
  const M = 32;
  const page = doc.addPage([W, H]);
  let y = H - M;
  const ink = rgb(0.1, 0.1, 0.12);
  const muted = rgb(0.38, 0.38, 0.42);
  const lineColor = rgb(0.75, 0.75, 0.78);

  const fit = (s: string, f: PDFFont, size: number, width: number) => {
    let t = pdfText(s);
    while (t.length > 1 && f.widthOfTextAtSize(t, size) > width) t = t.slice(0, -2) + '.';
    return t;
  };
  const text = (s: string, x: number, size = 10, f = font, color = ink, width = W - M - x) =>
    page.drawText(fit(s, f, size, width), { x, y, size, font: f, color });
  const right = (s: string, size = 10, f = font) => {
    const t = fit(s, f, size, 140);
    page.drawText(t, { x: W - M - f.widthOfTextAtSize(t, size), y, size, font: f, color: ink });
  };
  const rule = () =>
    page.drawLine({
      start: { x: M, y: y + 4 },
      end: { x: W - M, y: y + 4 },
      thickness: 0.5,
      color: lineColor,
    });

  text(d.tenantName, M, 14, bold);
  y -= 18;
  text('Fee receipt', M, 11, bold, muted);
  if (d.status) {
    const t = pdfText(d.status.toUpperCase());
    page.drawText(t, {
      x: W - M - bold.widthOfTextAtSize(t, 11),
      y,
      size: 11,
      font: bold,
      color: rgb(0.7, 0.1, 0.1),
    });
  }
  y -= 22;
  const facts: [string, string][] = [
    ['Receipt no.', d.receiptNo],
    ['Date', d.paidOn],
    ['Student', d.student.name],
    ['Admission no.', d.student.admissionNo ?? '-'],
    ['Class', d.student.groupName],
    ['Method', d.method],
  ];
  if (d.reference) facts.push(['Reference', d.reference]);
  for (const [k, v] of facts) {
    text(`${k}:`, M, 9, font, muted, 90);
    text(v, M + 92, 10, bold);
    y -= 14;
  }
  y -= 8;
  text('Particulars', M, 9, bold, muted);
  const t = 'Amount';
  page.drawText(t, {
    x: W - M - bold.widthOfTextAtSize(t, 9),
    y,
    size: 9,
    font: bold,
    color: muted,
  });
  y -= 14;
  rule();
  for (const l of d.lines) {
    if (y < M + 80) {
      text('...', M);
      y -= 14;
      break;
    }
    text(l.label, M, 10, font, ink, W - 2 * M - 150);
    right(l.amount);
    y -= 14;
  }
  if (d.advance) {
    text('Held as advance', M, 10, font, muted);
    right(d.advance);
    y -= 14;
  }
  rule();
  y -= 4;
  text('Total received', M, 11, bold);
  right(d.total, 11, bold);
  y -= 30;
  text('This is a computer-generated receipt.', M, 8, font, muted);
  if (d.issuedBy) {
    y -= 12;
    text(`Recorded by ${d.issuedBy}`, M, 8, font, muted);
  }
  return doc.save();
}

export interface TallyVoucher {
  date: string; // YYYY-MM-DD
  number: string;
  type: 'Receipt' | 'Payment' | 'Journal';
  narration: string;
  /** Positive is debit, negative is credit, in major units. */
  postings: { ledger: string; amount: number }[];
}

const xml = (s: string) =>
  s.replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[c]!,
  );

/**
 * Tally Prime import XML (ADR 0010 §10). Tally's sign convention: a debit is
 * ISDEEMEDPOSITIVE=Yes with a negative AMOUNT.
 */
export function tallyXml(company: string, vouchers: readonly TallyVoucher[]): string {
  const out: string[] = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<ENVELOPE><HEADER><TALLYREQUEST>Import Data</TALLYREQUEST></HEADER><BODY><IMPORTDATA>',
    `<REQUESTDESC><REPORTNAME>Vouchers</REPORTNAME><STATICVARIABLES><SVCURRENTCOMPANY>${xml(company)}</SVCURRENTCOMPANY></STATICVARIABLES></REQUESTDESC>`,
    '<REQUESTDATA>',
  ];
  for (const v of vouchers) {
    out.push(
      `<TALLYMESSAGE xmlns:UDF="TallyUDF"><VOUCHER VCHTYPE="${v.type}" ACTION="Create">`,
      `<DATE>${v.date.replace(/-/g, '')}</DATE><VOUCHERTYPENAME>${v.type}</VOUCHERTYPENAME>`,
      `<VOUCHERNUMBER>${xml(v.number)}</VOUCHERNUMBER><NARRATION>${xml(v.narration)}</NARRATION>`,
    );
    for (const p of v.postings) {
      const debit = p.amount > 0;
      out.push(
        `<ALLLEDGERENTRIES.LIST><LEDGERNAME>${xml(p.ledger)}</LEDGERNAME>`,
        `<ISDEEMEDPOSITIVE>${debit ? 'Yes' : 'No'}</ISDEEMEDPOSITIVE>`,
        `<AMOUNT>${(-p.amount).toFixed(2)}</AMOUNT></ALLLEDGERENTRIES.LIST>`,
      );
    }
    out.push('</VOUCHER></TALLYMESSAGE>');
  }
  out.push('</REQUESTDATA></IMPORTDATA></BODY></ENVELOPE>');
  return out.join('\n');
}
