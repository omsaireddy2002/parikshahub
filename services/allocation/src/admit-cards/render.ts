import PDFDocument from 'pdfkit';
import QRCode from 'qrcode';
import type { AdmitCard } from '../../generated/prisma';

/**
 * Render one admit card PDF: name, photo, centre, shift, seat, QR code.
 * Only built-in PDF fonts (Helvetica), so no font files are needed.
 * The PDF's creation date is the card's creation time, not "now", so
 * re-rendering the same card version gives the same document.
 */

const SHIFT_TIMES: Record<number, string> = {
  1: 'Shift 1 - Day 1, 09:30 to 12:00',
  2: 'Shift 2 - Day 1, 14:30 to 17:00',
  3: 'Shift 3 - Day 2, 09:30 to 12:00',
};

export async function renderAdmitCard(card: AdmitCard, photo: Buffer, qrUrl: string): Promise<Buffer> {
  const qrPng = await QRCode.toBuffer(qrUrl, { type: 'png', errorCorrectionLevel: 'M', margin: 1, width: 180 });

  const doc = new PDFDocument({
    size: 'A5',
    layout: 'landscape',
    margin: 28,
    info: { Title: `Admit card ${card.id} v${card.version}`, Author: 'Saptagiri State Recruitment Board', CreationDate: card.createdAt },
  });
  const chunks: Buffer[] = [];
  doc.on('data', (c: Buffer) => chunks.push(c));
  const done = new Promise<Buffer>((resolve) => doc.on('end', () => resolve(Buffer.concat(chunks))));

  doc.font('Helvetica-Bold').fontSize(14).text('Saptagiri State Recruitment Board', { align: 'center' });
  doc.font('Helvetica').fontSize(11).text('Combined Recruitment Examination - Admit Card', { align: 'center' });
  doc.moveDown(0.8);

  const top = doc.y;
  doc.image(photo, 28, top, { fit: [96, 120] });
  doc.rect(28, top, 96, 120).stroke();

  const x = 140;
  const row = (label: string, value: string) => {
    doc.font('Helvetica-Bold').fontSize(9).text(label, x, doc.y, { continued: true });
    doc.font('Helvetica').text(`  ${value}`);
    doc.moveDown(0.25);
  };
  doc.y = top;
  row('Name', card.printedName);
  row('Application ID', card.applicantId);
  row('Centre', `${card.centreName} (${card.centreId}), district ${card.districtCode}`);
  row('Shift', SHIFT_TIMES[card.shift] ?? `Shift ${card.shift}`);
  row('Seat number', String(card.seatNumber));
  if (card.scribe) row('Scribe', 'Approved - scribe assigned');
  row('Card version', `${card.version} (card ${card.id})`);

  doc.image(qrPng, 470, top, { width: 100 });
  doc.font('Helvetica').fontSize(7).text('Scan to verify', 470, top + 104, { width: 100, align: 'center' });

  doc.font('Helvetica').fontSize(8).text(
    'Bring this card and an original photo ID. Only the latest version of this card is valid; ' +
      'scan the QR code to check. Report 30 minutes before the shift.',
    28,
    top + 150,
    { width: 540 },
  );
  doc.end();
  return done;
}
