
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { existsSync } from 'fs';
import { join } from 'path';
import PDFDocument from 'pdfkit';
import QRCode from 'qrcode';
import { GivingType } from '@prisma/client';

type Doc = InstanceType<typeof PDFDocument>;

export interface OrgHeader {
  name: string;
  address?: string | null;
  phone?: string | null;
  email?: string | null;
}

export interface ReceiptData {
  receiptNumber: string;
  organization: OrgHeader;
  paidAt: Date;
  amount: string;
  currency: string;
  method: string;
  reference?: string | null;
  description: string;
  unitLabel: string;
  payerName?: string | null;
  invoiceTotal: string;
  invoicePaidToDate: string;
  invoiceBalance: string;
  invoiceStatus: string;
}

export interface StatementEntry {
  date: Date;
  description: string;
  reference?: string | null;
  debit?: string;
  credit?: string;
  balance: string;
}

export interface StatementData {
  organization: OrgHeader;
  unitLabel: string;
  residents: string[];
  from: Date;
  to: Date;
  currency: string;
  opening: string;
  entries: StatementEntry[];
  totalCharged: string;
  totalPaid: string;
  closing: string;
  generatedAt: Date;
}

export interface ReportData {
  organization: OrgHeader;
  asAt: Date;
  currency: string;
  billed: string;
  collected: string;
  outstanding: string;
  overdue: string;
  collectionRate: number | null;
  byCharge: {
    name: string;
    type: string;
    billed: string;
    collected: string;
    outstanding: string;
  }[];
  defaulters: {
    unit: string;
    billedTo: string;
    invoices: number;
    owed: string;
  }[];
}

export interface GivingStatementData {
  organization: OrgHeader;

  memberName: string;
  memberNumber: string | null;

  year: number;
  from: Date;
  to: Date;

  currency: string;

  gifts: {
    date: Date;
    type: GivingType;
    reference: string | null;
    notes: string | null;
    amount: string;
  }[];

  byType: {
    type: GivingType;
    count: number;
    total: string;
  }[];

  total: string;

  pledges: {
    title: string;
    target: string;
    paid: string;
    status: string;
  }[];

  generatedAt: Date;
}

interface Column {
  header: string;
  width: number;
  align?: 'left' | 'right';
}

const COLOR = {
  text: '#111111',
  muted: '#666666',
  line: '#dddddd',
  accent: '#1b5e20',
  panel: '#eef6ef',
};

const METHOD_LABEL: Record<string, string> = {
  CASH: 'Cash',
  BANK_TRANSFER: 'Bank transfer',
  CARD: 'Card',
  USSD: 'USSD',
  WALLET: 'Wallet',
  OTHER: 'Other',
};

export const methodLabel = (method: string): string =>
  METHOD_LABEL[method] ?? method;

const formatDate = (date: Date): string =>
  date.toLocaleDateString('en-GB', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    timeZone: 'Africa/Lagos',
  });

@Injectable()
export class PdfService {
  private readonly log = new Logger(PdfService.name);

  private readonly fonts: {
    regular: string;
    semiBold: string;
    bold: string;
    italic: string;
    boldItalic: string;
  } | null;

  constructor(config: ConfigService) {
    const dir =
      config.get<string>('PDF_FONT_DIR') ??
      join(process.cwd(), 'assets', 'fonts');

    const regular = join(dir, 'NotoSans-Regular.ttf');
    const semiBold = join(dir, 'NotoSans-SemiBold.ttf');
    const bold = join(dir, 'NotoSans-Bold.ttf');
    const italic = join(dir, 'NotoSans-Italic.ttf');
    const boldItalic = join(dir, 'NotoSans-BoldItalic.ttf');

    const requiredFonts = [
      regular,
      semiBold,
      bold,
      italic,
      boldItalic,
    ];

    if (requiredFonts.every((font) => existsSync(font))) {
      this.fonts = {
        regular,
        semiBold,
        bold,
        italic,
        boldItalic,
      };
    } else {
      this.fonts = null;

      const missing = requiredFonts
        .filter((font) => !existsSync(font))
        .map((font) => font.split(/[\\/]/).pop())
        .join(', ');

      this.log.warn(
        `Some PDF fonts were not found in ${dir}: ${missing}. ` +
          `Documents will fall back to Helvetica. ` +
          `Make sure all five Noto Sans font files are available.`,
      );
    }
  }

  // ---------- low-level helpers ----------

  private create(title: string): Doc {
    const doc = new PDFDocument({
      size: 'A4',
      margin: 50,
      bufferPages: true,
      info: { Title: title, Producer: 'Neighborhood' },
    });

    if (this.fonts) {
      doc.registerFont('Body', this.fonts.regular);
      doc.registerFont('SemiBold', this.fonts.semiBold);
      doc.registerFont('Bold', this.fonts.bold);
      doc.registerFont('Italic', this.fonts.italic);
      doc.registerFont('BoldItalic', this.fonts.boldItalic);
    }

    return doc;
  }

  private collect(doc: Doc): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];

      doc.on('data', (chunk: Buffer) => chunks.push(chunk));
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', reject);
    });
  }

  private body(doc: Doc) {
    doc.font(this.fonts ? 'Body' : 'Helvetica');
  }

  private semiBold(doc: Doc) {
    doc.font(this.fonts ? 'SemiBold' : 'Helvetica-Bold');
  }

  private bold(doc: Doc) {
    doc.font(this.fonts ? 'Bold' : 'Helvetica-Bold');
  }

  private italic(doc: Doc) {
    doc.font(this.fonts ? 'Italic' : 'Helvetica-Oblique');
  }

  private boldItalic(doc: Doc) {
    doc.font(this.fonts ? 'BoldItalic' : 'Helvetica-BoldOblique');
  }

  /** Without an embedded font, characters the basic font cannot draw are simplified. */
  private t(text: string | null | undefined): string {
    const value = text ?? '';

    if (this.fonts) return value;

    return value
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/₦/g, 'NGN ')
      .replace(/[^\x20-\x7E]/g, '?');
  }

  /** 12,500.00 */
  private num(value: string | number): string {
    return Number(value).toLocaleString('en-NG', {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    });
  }

  /** ₦12,500.00, or NGN 12,500.00 without an embedded font. */
  private money(value: string | number, currency = 'NGN'): string {
    return this.fonts && currency === 'NGN'
      ? `₦${this.num(value)}`
      : `${currency} ${this.num(value)}`;
  }

  private letterhead(doc: Doc, org: OrgHeader, title: string) {
    const left = doc.page.margins.left;
    const width = doc.page.width - left - doc.page.margins.right;

    this.bold(doc);
    doc.fontSize(18).fillColor(COLOR.text).text(this.t(org.name), left, 50, { width });

    this.body(doc);
    doc.fontSize(9).fillColor(COLOR.muted);

    for (const line of [org.address, org.phone, org.email]) {
      if (line) doc.text(this.t(line), { width });
    }

    doc.moveDown(0.6);

    const y = doc.y;

    doc.moveTo(left, y).lineTo(left + width, y).strokeColor(COLOR.line).lineWidth(1).stroke();

    this.bold(doc);
    doc.fontSize(13).fillColor(COLOR.accent).text(this.t(title), left, y + 10, { width });
    doc.moveDown(0.8);
  }

  /** Label and value pairs, one per line. */
  private keyValues(doc: Doc, rows: [string, string][]) {
    const left = doc.page.margins.left;

    for (const [label, value] of rows) {
      const y = doc.y;

      this.semiBold(doc);
      doc.fontSize(9).fillColor(COLOR.muted).text(this.t(label), left, y, { width: 120 });

      this.body(doc);
      doc.fontSize(10).fillColor(COLOR.text).text(this.t(value), left + 130, y, { width: 365 });

      doc.y = Math.max(doc.y, y + 14) + 4;
    }

    doc.x = left;
  }

  private table(doc: Doc, columns: Column[], rows: string[][]) {
    const left = doc.page.margins.left;
    const total = columns.reduce((sum, column) => sum + column.width, 0);
    const limit = () => doc.page.height - doc.page.margins.bottom - 20;

    let y = doc.y;

    const drawRow = (cells: string[], header: boolean) => {
      doc.fontSize(9);
      header ? this.semiBold(doc) : this.body(doc);

      const heights = cells.map((cell, i) =>
        doc.heightOfString(this.t(cell), { width: columns[i].width - 8 }),
      );
      const height = Math.max(12, ...heights) + 8;

      if (y + height > limit()) {
        doc.addPage();
        y = doc.page.margins.top;

        if (!header) drawRow(columns.map((column) => column.header), true);

        doc.fontSize(9);
        header ? this.semiBold(doc) : this.body(doc);
      }

      if (header) {
        doc.rect(left, y, total, height).fill('#f2f2f2');
      }

      doc.fillColor(COLOR.text);

      let x = left;

      cells.forEach((cell, i) => {
        doc.text(this.t(cell), x + 4, y + 4, {
          width: columns[i].width - 8,
          align: columns[i].align ?? 'left',
        });
        x += columns[i].width;
      });

      y += height;

      doc
        .moveTo(left, y)
        .lineTo(left + total, y)
        .strokeColor(COLOR.line)
        .lineWidth(0.5)
        .stroke();
    };

    drawRow(columns.map((column) => column.header), true);

    if (rows.length === 0) {
      this.body(doc);
      doc.fontSize(9).fillColor(COLOR.muted).text('Nothing to show.', left + 4, y + 6);
      y += 24;
    }

    for (const row of rows) drawRow(row, false);

    doc.x = left;
    doc.y = y + 8;
  }

  private footers(doc: Doc, generatedAt: Date) {
    const range = doc.bufferedPageRange();

    for (let i = range.start; i < range.start + range.count; i++) {
      doc.switchToPage(i);

      const bottom = doc.page.margins.bottom;
      doc.page.margins.bottom = 0;

      this.body(doc);
      doc
        .fontSize(8)
        .fillColor(COLOR.muted)
        .text(
          `Generated ${formatDate(generatedAt)}  |  Page ${i + 1} of ${range.count}`,
          doc.page.margins.left,
          doc.page.height - 36,
          { align: 'center', width: doc.page.width - doc.page.margins.left - doc.page.margins.right },
        );

      doc.page.margins.bottom = bottom;
    }
  }

  // ---------- documents ----------

  async receipt(data: ReceiptData, verifyBaseUrl?: string): Promise<Buffer> {
    const doc = this.create(`Receipt ${data.receiptNumber}`);
    const done = this.collect(doc);
    const left = doc.page.margins.left;
    const width = doc.page.width - left - doc.page.margins.right;

    this.letterhead(doc, data.organization, 'PAYMENT RECEIPT');

    this.keyValues(doc, [
      ['Receipt no.', data.receiptNumber],
      ['Date paid', formatDate(data.paidAt)],
      ['Received from', data.payerName ?? '-'],
      ['Unit', data.unitLabel],
      ['For', data.description],
      [
        'Payment method',
        data.reference
          ? `${methodLabel(data.method)} (ref ${data.reference})`
          : methodLabel(data.method),
      ],
    ]);

    // The amount, large.
    const boxY = doc.y + 6;

    doc.roundedRect(left, boxY, width, 64, 6).fill(COLOR.panel);

    this.bold(doc);
    doc.fontSize(9).fillColor(COLOR.accent).text('AMOUNT PAID', left + 16, boxY + 12);
    doc.fontSize(22).text(this.t(this.money(data.amount, data.currency)), left + 16, boxY + 26);

    doc.x = left;
    doc.y = boxY + 82;

    this.keyValues(doc, [
      ['Invoice total', this.money(data.invoiceTotal, data.currency)],
      ['Paid to date', this.money(data.invoicePaidToDate, data.currency)],
      ['Balance remaining', this.money(data.invoiceBalance, data.currency)],
      ['Invoice status', data.invoiceStatus.replace('_', ' ').toLowerCase()],
    ]);

    // A code anyone can scan to confirm the receipt is genuine.
    const verifyY = doc.y + 14;

    if (verifyBaseUrl) {
      const url = `${verifyBaseUrl.replace(/\/$/, '')}/${data.receiptNumber}`;
      const qr = await QRCode.toBuffer(url, { margin: 1, width: 220 });

      doc.image(qr, left, verifyY, { width: 90 });

      this.bold(doc);
      doc.fontSize(9).fillColor(COLOR.text).text('Verify this receipt', left + 104, verifyY + 8);
      this.body(doc);
      doc
        .fontSize(8)
        .fillColor(COLOR.muted)
        .text(`Scan the code, or check the number ${data.receiptNumber}.`, left + 104, verifyY + 22, { width: 330 })
        .text(this.t(url), left + 104, doc.y + 2, { width: 330 });

      doc.y = verifyY + 100;
    } else {
      this.body(doc);
      doc
        .fontSize(8)
        .fillColor(COLOR.muted)
        .text(`Receipt number ${data.receiptNumber}`, left, verifyY);
    }

    this.body(doc);
    doc
      .fontSize(8)
      .fillColor(COLOR.muted)
      .text('This receipt was generated electronically and is valid without a signature.', left, doc.y + 6, { width });

    this.footers(doc, new Date());
    doc.end();

    return done;
  }

  async statement(data: StatementData): Promise<Buffer> {
    const doc = this.create(`Statement ${data.unitLabel}`);
    const done = this.collect(doc);

    this.letterhead(doc, data.organization, 'STATEMENT OF ACCOUNT');

    this.keyValues(doc, [
      ['Unit', data.unitLabel],
      ['Residents', data.residents.length ? data.residents.join(', ') : '-'],
      ['Period', `${formatDate(data.from)} to ${formatDate(data.to)}`],
      ['Opening balance', this.money(data.opening, data.currency)],
    ]);

    this.table(
      doc,
      [
        { header: 'Date', width: 62 },
        { header: 'Description', width: 178 },
        { header: 'Reference', width: 85 },
        { header: 'Charged', width: 55, align: 'right' },
        { header: 'Paid', width: 55, align: 'right' },
        { header: 'Balance', width: 60, align: 'right' },
      ],
      data.entries.map((entry) => [
        formatDate(entry.date),
        entry.description,
        entry.reference ?? '',
        entry.debit ? this.num(entry.debit) : '',
        entry.credit ? this.num(entry.credit) : '',
        this.num(entry.balance),
      ]),
    );

    this.keyValues(doc, [
      ['Total charged', this.money(data.totalCharged, data.currency)],
      ['Total paid', this.money(data.totalPaid, data.currency)],
      ['Closing balance', this.money(data.closing, data.currency)],
    ]);

    this.body(doc);
    doc
      .fontSize(8)
      .fillColor(COLOR.muted)
      .text('A positive balance is the amount still owed. All amounts are in naira.', doc.page.margins.left, doc.y + 4);

    this.footers(doc, data.generatedAt);
    doc.end();

    return done;
  }

  async report(data: ReportData): Promise<Buffer> {
    const doc = this.create(`Dues report ${formatDate(data.asAt)}`);
    const done = this.collect(doc);

    this.letterhead(doc, data.organization, 'DUES COLLECTION REPORT');

    this.keyValues(doc, [
      ['As at', formatDate(data.asAt)],
      ['Total billed', this.money(data.billed, data.currency)],
      ['Total collected', this.money(data.collected, data.currency)],
      ['Outstanding', this.money(data.outstanding, data.currency)],
      ['Overdue', this.money(data.overdue, data.currency)],
      [
        'Collection rate',
        data.collectionRate === null ? '-' : `${data.collectionRate}%`,
      ],
    ]);

    this.bold(doc);
    doc.fontSize(11).fillColor(COLOR.text).text('By charge', doc.page.margins.left, doc.y + 6);
    doc.moveDown(0.4);

    this.table(
      doc,
      [
        { header: 'Charge', width: 185 },
        { header: 'Type', width: 55 },
        { header: 'Billed', width: 85, align: 'right' },
        { header: 'Collected', width: 85, align: 'right' },
        { header: 'Outstanding', width: 85, align: 'right' },
      ],
      data.byCharge.map((row) => [
        row.name,
        row.type,
        this.num(row.billed),
        this.num(row.collected),
        this.num(row.outstanding),
      ]),
    );

    this.bold(doc);
    doc.fontSize(11).fillColor(COLOR.text).text('Units with the largest overdue balances', doc.page.margins.left, doc.y + 6);
    doc.moveDown(0.4);

    this.table(
      doc,
      [
        { header: 'Unit', width: 100 },
        { header: 'Billed to', width: 195 },
        { header: 'Invoices', width: 60, align: 'right' },
        { header: 'Owed', width: 140, align: 'right' },
      ],
      data.defaulters.map((row) => [
        row.unit,
        row.billedTo,
        String(row.invoices),
        this.num(row.owed),
      ]),
    );

    this.footers(doc, data.asAt);
    doc.end();

    return done;
  }
    async givingStatement(data: GivingStatementData): Promise<Buffer> {
    const doc = this.create(`Giving statement ${data.year}`);
    const done = this.collect(doc);

    this.letterhead(doc, data.organization, 'GIVING STATEMENT');

    this.keyValues(doc, [
      ['Member name', data.memberName],
      ['Member number', data.memberNumber ?? '-'],
      ['Statement year', String(data.year)],
      [
        'Period',
        `${formatDate(data.from)} to ${formatDate(data.to)}`,
      ],
      ['Total giving', this.money(data.total, data.currency)],
    ]);

    this.bold(doc);
    doc
      .fontSize(11)
      .fillColor(COLOR.text)
      .text('Giving summary by type', doc.page.margins.left, doc.y + 6);

    doc.moveDown(0.4);

    this.table(
      doc,
      [
        { header: 'Giving type', width: 250 },
        { header: 'Number', width: 90, align: 'right' },
        { header: 'Total', width: 140, align: 'right' },
      ],
      data.byType.map((item) => [
        item.type.replace(/_/g, ' '),
        String(item.count),
        this.money(item.total, data.currency),
      ]),
    );

    this.bold(doc);
    doc
      .fontSize(11)
      .fillColor(COLOR.text)
      .text('Giving history', doc.page.margins.left, doc.y + 6);

    doc.moveDown(0.4);

    this.table(
      doc,
      [
        { header: 'Date', width: 75 },
        { header: 'Type', width: 100 },
        { header: 'Reference', width: 125 },
        { header: 'Amount', width: 180, align: 'right' },
      ],
      data.gifts.map((gift) => [
        formatDate(gift.date),
        gift.type.replace(/_/g, ' '),
        gift.reference ?? '-',
        this.money(gift.amount, data.currency),
      ]),
    );

    this.bold(doc);
    doc
      .fontSize(11)
      .fillColor(COLOR.text)
      .text('Pledge summary', doc.page.margins.left, doc.y + 6);

    doc.moveDown(0.4);

    this.table(
      doc,
      [
        { header: 'Pledge', width: 165 },
        { header: 'Target', width: 90, align: 'right' },
        { header: 'Paid', width: 90, align: 'right' },
        { header: 'Status', width: 135 },
      ],
      data.pledges.map((pledge) => [
        pledge.title,
        this.money(pledge.target, data.currency),
        this.money(pledge.paid, data.currency),
        pledge.status.replace(/_/g, ' ').toLowerCase(),
      ]),
    );

    this.body(doc);
    doc
      .fontSize(8)
      .fillColor(COLOR.muted)
      .text(
        'This statement is provided for personal record-keeping. ' +
          'Please contact the church administration if you notice any discrepancy.',
        doc.page.margins.left,
        doc.y + 4,
        {
          width:
            doc.page.width -
            doc.page.margins.left -
            doc.page.margins.right,
        },
      );

    this.footers(doc, data.generatedAt);
    doc.end();

    return done;
  }
}
