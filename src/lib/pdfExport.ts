import { jsPDF } from 'jspdf';
import autoTable from 'jspdf-autotable';
import type {
  Activity,
  Company,
  Contact,
  CurrencyCode,
  Deal,
  PipelineStageConfig,
  Quote,
  TeamMember,
} from '../types/crm';
import { convertToBaseCurrency } from '../utils/currency';
import { formatCurrency, formatShortDate, todayISO } from '../utils/formatters';
import {
  computeLeadSourceRows,
  computeMonthlyRevenueSeries,
  computeRepLeaderboard,
  computeStageConversionFunnel,
} from '../utils/reportsAnalytics';

export interface GeneratedPdfResult {
  doc: jsPDF;
  filename: string;
  arrayBuffer: ArrayBuffer;
  bytes: Uint8Array;
  file: File;
  base64: string;
}

interface FontCache {
  regularBase64: string;
  boldBase64: string;
}

let fontCachePromise: Promise<FontCache> | null = null;

function uint8ToBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(bytes).toString('base64');
  }
  const CHUNK_SIZE = 0x8000;
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i += CHUNK_SIZE) {
    const chunk = bytes.subarray(i, i + CHUNK_SIZE);
    parts.push(String.fromCharCode(...chunk));
  }
  return btoa(parts.join(''));
}

async function loadFontBytes(filename: string): Promise<Uint8Array> {
  if (typeof window !== 'undefined' && typeof fetch === 'function') {
    const res = await fetch(`/fonts/${filename}`);
    if (res.ok) {
      const buf = await res.arrayBuffer();
      return new Uint8Array(buf);
    }
  }
  // Node / Vitest fallback
  const fs = await import('node:fs/promises');
  const path = await import('node:path');
  const filePath = path.resolve(process.cwd(), 'public', 'fonts', filename);
  const buffer = await fs.readFile(filePath);
  return new Uint8Array(buffer);
}

async function getUnicodeFonts(): Promise<FontCache> {
  if (!fontCachePromise) {
    fontCachePromise = (async () => {
      const [regBytes, boldBytes] = await Promise.all([
        loadFontBytes('DejaVuSans.ttf'),
        loadFontBytes('DejaVuSans-Bold.ttf'),
      ]);
      return {
        regularBase64: uint8ToBase64(regBytes),
        boldBase64: uint8ToBase64(boldBytes),
      };
    })().catch((err) => {
      fontCachePromise = null;
      throw err;
    });
  }
  return fontCachePromise;
}

async function createUnicodePdfDocument(orientation: 'portrait' | 'landscape' = 'portrait'): Promise<jsPDF> {
  const doc = new jsPDF({ orientation, unit: 'mm', format: 'a4', compress: true });
  const fonts = await getUnicodeFonts();
  doc.addFileToVFS('DejaVuSans.ttf', fonts.regularBase64);
  doc.addFont('DejaVuSans.ttf', 'DejaVuSans', 'normal');
  doc.addFileToVFS('DejaVuSans-Bold.ttf', fonts.boldBase64);
  doc.addFont('DejaVuSans-Bold.ttf', 'DejaVuSans', 'bold');
  doc.setFont('DejaVuSans', 'normal');
  return doc;
}

export function sanitizePdfFilenameSegment(value: string, fallback = 'Document'): string {
  const cleaned = String(value || '')
    .trim()
    .replace(/[\\/:*?"<>|\x00-\x1F]+/g, '')
    .replace(/\s+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '');
  return (cleaned || fallback).slice(0, 64);
}

export function buildQuotePdfFilename(quote: Pick<Quote, 'number' | 'kind' | 'companyName' | 'contactName'>): string {
  const docNum = sanitizePdfFilenameSegment(quote.number || quote.kind || 'Quote', 'Quote');
  const client = sanitizePdfFilenameSegment(
    quote.companyName || quote.contactName || 'Client',
    'Client'
  );
  return `${docNum}_${client}.pdf`;
}

function finalizePdfResult(doc: jsPDF, filename: string): GeneratedPdfResult {
  const rawBuffer = doc.output('arraybuffer');
  const bytes = new Uint8Array(rawBuffer);
  const base64 = uint8ToBase64(bytes);
  const file =
    typeof File !== 'undefined'
      ? new File([bytes], filename, { type: 'application/pdf' })
      : (({
          name: filename,
          size: bytes.byteLength,
          type: 'application/pdf',
        } as unknown) as File);
  return {
    doc,
    filename,
    arrayBuffer: rawBuffer,
    bytes,
    file,
    base64,
  };
}

function addPageFooters(doc: jsPDF, leftFooterText: string) {
  const totalPages = doc.getNumberOfPages();
  const pageWidth = doc.internal.pageSize.getWidth();
  const pageHeight = doc.internal.pageSize.getHeight();
  for (let i = 1; i <= totalPages; i++) {
    doc.setPage(i);
    doc.setDrawColor(226, 232, 240);
    doc.line(14, pageHeight - 13, pageWidth - 14, pageHeight - 13);
    doc.setFont('DejaVuSans', 'normal');
    doc.setFontSize(8);
    doc.setTextColor(100, 116, 139);
    doc.text(leftFooterText, 14, pageHeight - 8);
    doc.text(`Page ${i} of ${totalPages}`, pageWidth - 14, pageHeight - 8, { align: 'right' });
  }
}

export async function buildQuoteOrInvoicePdf(params: {
  quote: Quote;
  workspaceName: string;
  baseCurrency: CurrencyCode;
  contact?: Contact;
  company?: Company;
  approvalRecord?: { fullName: string; approvedAt?: string };
}): Promise<GeneratedPdfResult> {
  const { quote, workspaceName, baseCurrency, contact, company, approvalRecord } = params;
  const doc = await createUnicodePdfDocument('portrait');
  const pageWidth = doc.internal.pageSize.getWidth();
  const pageHeight = doc.internal.pageSize.getHeight();
  const pCurr = quote.currencyCode || baseCurrency;
  const docTitle = quote.kind === 'Invoice' ? 'INVOICE' : 'PROPOSAL / QUOTE';

  // Header Banner
  doc.setFillColor(15, 23, 42);
  doc.rect(0, 0, pageWidth, 34, 'F');

  doc.setTextColor(96, 165, 250);
  doc.setFont('DejaVuSans', 'bold');
  doc.setFontSize(9);
  doc.text(docTitle, 14, 12);

  doc.setTextColor(255, 255, 255);
  doc.setFont('DejaVuSans', 'bold');
  doc.setFontSize(16);
  doc.text(workspaceName || 'Veylo CRM', 14, 21);

  if (quote.title) {
    doc.setFont('DejaVuSans', 'normal');
    doc.setFontSize(9.5);
    doc.setTextColor(203, 213, 225);
    doc.text(quote.title, 14, 28, { maxWidth: 112 });
  }

  // Right metadata in header
  doc.setTextColor(255, 255, 255);
  doc.setFont('DejaVuSans', 'bold');
  doc.setFontSize(12);
  doc.text(quote.number || quote.kind, pageWidth - 14, 13, { align: 'right' });

  doc.setFont('DejaVuSans', 'normal');
  doc.setFontSize(8.5);
  doc.setTextColor(203, 213, 225);
  doc.text(`Issued: ${formatShortDate(quote.issueDate)}`, pageWidth - 14, 19.5, { align: 'right' });
  doc.text(`Due: ${formatShortDate(quote.dueDate)}`, pageWidth - 14, 24.5, { align: 'right' });
  doc.text(`Status: ${quote.status}`, pageWidth - 14, 29.5, { align: 'right' });

  // Prepared For & Document Details block
  let y = 44;
  doc.setFillColor(248, 250, 252);
  doc.setDrawColor(226, 232, 240);
  doc.roundedRect(14, y, pageWidth - 28, 26, 2, 2, 'FD');

  doc.setFont('DejaVuSans', 'bold');
  doc.setFontSize(8);
  doc.setTextColor(100, 116, 139);
  doc.text('PREPARED FOR', 18, y + 6);

  const clientPrimary =
    quote.companyName || company?.name || quote.contactName || contact?.email || 'Client Account';
  const contactLine =
    [
      quote.contactName || (contact ? `${contact.firstName} ${contact.lastName}`.trim() : ''),
      contact?.email || '',
      contact?.phone || '',
    ]
      .filter(Boolean)
      .join(' · ') || '';

  doc.setFont('DejaVuSans', 'bold');
  doc.setFontSize(11);
  doc.setTextColor(15, 23, 42);
  doc.text(clientPrimary, 18, y + 12.5, { maxWidth: 105 });

  if (contactLine) {
    doc.setFont('DejaVuSans', 'normal');
    doc.setFontSize(8.5);
    doc.setTextColor(71, 85, 105);
    doc.text(contactLine, 18, y + 18.5, { maxWidth: 105 });
  }

  doc.setFont('DejaVuSans', 'bold');
  doc.setFontSize(8);
  doc.setTextColor(100, 116, 139);
  doc.text('DOCUMENT SUMMARY', pageWidth - 18, y + 6, { align: 'right' });

  doc.setFont('DejaVuSans', 'normal');
  doc.setFontSize(8.5);
  doc.setTextColor(51, 65, 85);
  doc.text(`Currency: ${pCurr}`, pageWidth - 18, y + 12.5, { align: 'right' });
  if (quote.dealTitle) {
    doc.text(`Deal: ${quote.dealTitle}`, pageWidth - 18, y + 18.5, {
      align: 'right',
      maxWidth: 70,
    });
  }

  y += 33;

  // Line items table
  const items = Array.isArray(quote.items) ? quote.items : [];
  const lineRows =
    items.length > 0
      ? items.map((item) => [
          item.description || 'Line item',
          String(item.quantity ?? 1),
          formatCurrency(item.unitPrice ?? 0, pCurr),
          formatCurrency((item.quantity ?? 1) * (item.unitPrice ?? 0), pCurr),
        ])
      : [['No line items added to this document.', '—', '—', formatCurrency(quote.total || 0, pCurr)]];

  autoTable(doc, {
    startY: y,
    head: [['Description', 'Qty', 'Unit Price', 'Amount']],
    body: lineRows,
    margin: { left: 14, right: 14, bottom: 20 },
    showHead: 'everyPage',
    rowPageBreak: 'avoid',
    styles: {
      font: 'DejaVuSans',
      fontSize: 9,
      cellPadding: 3.2,
      textColor: [15, 23, 42],
      overflow: 'linebreak',
      lineColor: [226, 232, 240],
      lineWidth: 0.2,
    },
    headStyles: {
      font: 'DejaVuSans',
      fontStyle: 'bold',
      fillColor: [241, 245, 249],
      textColor: [51, 65, 85],
      fontSize: 8.5,
    },
    alternateRowStyles: {
      fillColor: [248, 250, 252],
    },
    columnStyles: {
      0: { cellWidth: 'auto', halign: 'left' },
      1: { cellWidth: 18, halign: 'right' },
      2: { cellWidth: 36, halign: 'right' },
      3: { cellWidth: 38, halign: 'right', fontStyle: 'bold' },
    },
  });

  const lastTableY = (doc as jsPDF & { lastAutoTable?: { finalY: number } }).lastAutoTable?.finalY ?? y + 20;
  y = lastTableY + 8;

  // Totals & FX Block (avoid cutting across page boundary)
  if (y + 38 > pageHeight - 18) {
    doc.addPage();
    y = 20;
  }

  const subtotal = items.reduce((sum, it) => sum + (it.quantity ?? 1) * (it.unitPrice ?? 0), 0);
  const conv = convertToBaseCurrency(quote.total, pCurr, quote.exchangeRateSnapshot, baseCurrency);

  const summaryW = 84;
  const summaryX = pageWidth - 14 - summaryW;
  let sy = y;

  doc.setFont('DejaVuSans', 'normal');
  doc.setFontSize(9);
  doc.setTextColor(71, 85, 105);
  doc.text('Subtotal', summaryX, sy);
  doc.text(formatCurrency(subtotal, pCurr), pageWidth - 14, sy, { align: 'right' });
  sy += 5.5;

  if (quote.discount > 0) {
    doc.text('Discount', summaryX, sy);
    doc.text(`-${formatCurrency(quote.discount, pCurr)}`, pageWidth - 14, sy, { align: 'right' });
    sy += 5.5;
  }

  doc.text(`Tax (${quote.taxRate || 0}%)`, summaryX, sy);
  doc.text('Included in total', pageWidth - 14, sy, { align: 'right' });
  sy += 4;

  doc.setDrawColor(203, 213, 225);
  doc.line(summaryX, sy, pageWidth - 14, sy);
  sy += 6;

  doc.setFont('DejaVuSans', 'bold');
  doc.setFontSize(11);
  doc.setTextColor(15, 23, 42);
  doc.text(`Total Due (${pCurr})`, summaryX, sy);
  doc.text(formatCurrency(quote.total, pCurr), pageWidth - 14, sy, { align: 'right' });
  sy += 6;

  if (conv.convertedFromForeign || conv.isLegacyBase) {
    doc.setFont('DejaVuSans', 'normal');
    doc.setFontSize(8);
    doc.setTextColor(100, 116, 139);
    doc.text(
      `Frozen FX: ≈ ${formatCurrency(conv.baseAmount, conv.snapshotBaseCurrency || baseCurrency)} (1 ${pCurr} = ${conv.rateUsed} ${conv.snapshotBaseCurrency || baseCurrency})`,
      pageWidth - 14,
      sy,
      { align: 'right' }
    );
    sy += 5.5;
  }

  y = Math.max(y + 10, sy + 4);

  // Client Documented Approval Record (if captured)
  if (approvalRecord?.fullName) {
    if (y + 22 > pageHeight - 18) {
      doc.addPage();
      y = 20;
    }
    doc.setFillColor(236, 253, 245);
    doc.setDrawColor(167, 243, 208);
    doc.roundedRect(14, y, pageWidth - 28, 16, 2, 2, 'FD');
    doc.setFont('DejaVuSans', 'bold');
    doc.setFontSize(8.5);
    doc.setTextColor(6, 95, 70);
    doc.text('DOCUMENTED CLIENT APPROVAL', 18, y + 6);
    doc.setFont('DejaVuSans', 'normal');
    doc.setFontSize(8.5);
    doc.text(
      `Approved by ${approvalRecord.fullName}${approvalRecord.approvedAt ? ` on ${formatShortDate(approvalRecord.approvedAt)}` : ''}`,
      18,
      y + 11.5
    );
    y += 22;
  }

  // Terms & Notes
  if (quote.notes?.trim()) {
    const noteLines = doc.splitTextToSize(quote.notes.trim(), pageWidth - 36);
    const boxHeight = Math.max(16, noteLines.length * 4.5 + 10);
    if (y + boxHeight > pageHeight - 18) {
      doc.addPage();
      y = 20;
    }
    doc.setFillColor(248, 250, 252);
    doc.setDrawColor(226, 232, 240);
    doc.roundedRect(14, y, pageWidth - 28, boxHeight, 2, 2, 'FD');
    doc.setFont('DejaVuSans', 'bold');
    doc.setFontSize(8.5);
    doc.setTextColor(30, 41, 59);
    doc.text('Terms & Notes', 18, y + 6);
    doc.setFont('DejaVuSans', 'normal');
    doc.setFontSize(8.5);
    doc.setTextColor(71, 85, 105);
    doc.text(noteLines, 18, y + 11.5);
  }

  const filename = buildQuotePdfFilename(quote);
  addPageFooters(doc, `${workspaceName || 'Veylo CRM'} · ${quote.number || quote.kind} · Generated ${formatShortDate(todayISO())}`);
  return finalizePdfResult(doc, filename);
}

export async function downloadQuoteOrInvoicePdf(params: {
  quote: Quote;
  workspaceName: string;
  baseCurrency: CurrencyCode;
  contact?: Contact;
  company?: Company;
}): Promise<GeneratedPdfResult> {
  const result = await buildQuoteOrInvoicePdf(params);
  result.doc.save(result.filename);
  return result;
}

export type ExecutiveReportType = 'executive' | 'pipeline' | 'winloss' | 'sources' | 'team';

export async function buildExecutiveReportPdf(params: {
  reportType: ExecutiveReportType;
  workspaceName: string;
  currency: CurrencyCode;
  deals: Deal[];
  stages: PipelineStageConfig[];
  contacts: Contact[];
  activities: Activity[];
  teamMembers: TeamMember[];
}): Promise<GeneratedPdfResult> {
  const { reportType, workspaceName, currency, deals, stages, contacts, activities, teamMembers } =
    params;
  const doc = await createUnicodePdfDocument('portrait');
  const pageWidth = doc.internal.pageSize.getWidth();
  const titleMap: Record<ExecutiveReportType, string> = {
    executive: 'Executive CRM Report',
    pipeline: 'Pipeline Funnel Report',
    winloss: 'Win / Loss Report',
    sources: 'Lead Source Performance Report',
    team: 'Team Leaderboard Report',
  };
  const reportTitle = titleMap[reportType] || 'Executive CRM Report';

  doc.setFillColor(15, 23, 42);
  doc.rect(0, 0, pageWidth, 30, 'F');
  doc.setTextColor(96, 165, 250);
  doc.setFont('DejaVuSans', 'bold');
  doc.setFontSize(9);
  doc.text('ANALYTICS REPORT', 14, 11);
  doc.setTextColor(255, 255, 255);
  doc.setFontSize(15);
  doc.text(reportTitle, 14, 20);
  doc.setFont('DejaVuSans', 'normal');
  doc.setFontSize(8.5);
  doc.setTextColor(203, 213, 225);
  doc.text(
    `${workspaceName || 'Veylo CRM'} · Currency: ${currency} · ${formatShortDate(todayISO())}`,
    14,
    26
  );

  let y = 38;
  const liveDeals = deals.filter((d) => !d.deletedAt);
  const wonDeals = liveDeals.filter((d) => d.status === 'Won');
  const lostDeals = liveDeals.filter((d) => d.status === 'Lost');
  const openDeals = liveDeals.filter((d) => d.status === 'Open');
  const wonRevenue = wonDeals.reduce(
    (sum, d) => sum + convertToBaseCurrency(d.value, d.currencyCode, d.exchangeRateSnapshot, currency).baseAmount,
    0
  );
  const openPipeline = openDeals.reduce(
    (sum, d) => sum + convertToBaseCurrency(d.value, d.currencyCode, d.exchangeRateSnapshot, currency).baseAmount,
    0
  );
  const winRate =
    wonDeals.length + lostDeals.length > 0
      ? Math.round((wonDeals.length / (wonDeals.length + lostDeals.length)) * 100)
      : 0;

  autoTable(doc, {
    startY: y,
    head: [['Active Contacts', 'Activities', 'Won Revenue', 'Open Pipeline', 'Win Rate']],
    body: [
      [
        String(contacts.filter((c) => !c.deletedAt).length),
        String(activities.filter((a) => !a.deletedAt).length),
        formatCurrency(wonRevenue, currency),
        formatCurrency(openPipeline, currency),
        `${winRate}%`,
      ],
    ],
    margin: { left: 14, right: 14 },
    styles: { font: 'DejaVuSans', fontSize: 9, cellPadding: 3 },
    headStyles: { font: 'DejaVuSans', fontStyle: 'bold', fillColor: [241, 245, 249], textColor: [51, 65, 85] },
  });
  y = ((doc as jsPDF & { lastAutoTable?: { finalY: number } }).lastAutoTable?.finalY ?? y + 18) + 8;

  if (reportType === 'executive' || reportType === 'pipeline') {
    const funnel = computeStageConversionFunnel(liveDeals, stages, currency);
    autoTable(doc, {
      startY: y,
      head: [['Stage', 'Deals', 'Total Value', 'Weighted Value', 'Avg Deal']],
      body: funnel.map((r) => [
        r.stage,
        String(r.count),
        formatCurrency(r.total, currency),
        formatCurrency(r.weighted, currency),
        formatCurrency(r.avg, currency),
      ]),
      margin: { left: 14, right: 14 },
      styles: { font: 'DejaVuSans', fontSize: 8.5, cellPadding: 2.8 },
      headStyles: { font: 'DejaVuSans', fontStyle: 'bold', fillColor: [241, 245, 249], textColor: [51, 65, 85] },
    });
    y = ((doc as jsPDF & { lastAutoTable?: { finalY: number } }).lastAutoTable?.finalY ?? y + 20) + 8;
  }

  if (reportType === 'executive') {
    const monthly = computeMonthlyRevenueSeries(liveDeals, currency, new Date(), 6, stages);
    autoTable(doc, {
      startY: y,
      head: [['Month', 'Won Deals', 'Won Revenue', 'Open Deals', 'Weighted Forecast']],
      body: monthly.map((m) => [
        m.label,
        String(m.wonCount),
        formatCurrency(m.wonRevenue, currency),
        String(m.openCount),
        formatCurrency(m.weightedForecast, currency),
      ]),
      margin: { left: 14, right: 14 },
      styles: { font: 'DejaVuSans', fontSize: 8.5, cellPadding: 2.8 },
      headStyles: { font: 'DejaVuSans', fontStyle: 'bold', fillColor: [241, 245, 249], textColor: [51, 65, 85] },
    });
    y = ((doc as jsPDF & { lastAutoTable?: { finalY: number } }).lastAutoTable?.finalY ?? y + 20) + 8;
  }

  if (reportType === 'winloss') {
    const closed = liveDeals.filter((d) => d.status !== 'Open');
    autoTable(doc, {
      startY: y,
      head: [['Deal Title', 'Company', 'Status', `Value (${currency})`, 'Lost Reason']],
      body:
        closed.length > 0
          ? closed.map((d) => [
              d.title,
              d.companyName || '—',
              d.status,
              formatCurrency(
                convertToBaseCurrency(d.value, d.currencyCode, d.exchangeRateSnapshot, currency).baseAmount,
                currency
              ),
              d.lostReason || '—',
            ])
          : [['No closed deals available.', '—', '—', '—', '—']],
      margin: { left: 14, right: 14 },
      styles: { font: 'DejaVuSans', fontSize: 8.5, cellPadding: 2.8 },
      headStyles: { font: 'DejaVuSans', fontStyle: 'bold', fillColor: [241, 245, 249], textColor: [51, 65, 85] },
    });
  } else if (reportType === 'sources') {
    const rows = computeLeadSourceRows(contacts, liveDeals, currency, stages);
    autoTable(doc, {
      startY: y,
      head: [['Source', 'Contacts', 'Deals', 'Open Value', 'Won Value', 'Avg Score']],
      body:
        rows.length > 0
          ? rows.map((r) => [
              r.source,
              String(r.contacts),
              String(r.deals),
              formatCurrency(r.openVal, currency),
              formatCurrency(r.wonVal, currency),
              String(r.avgScore),
            ])
          : [['No source data available.', '0', '0', '—', '—', '0']],
      margin: { left: 14, right: 14 },
      styles: { font: 'DejaVuSans', fontSize: 8.5, cellPadding: 2.8 },
      headStyles: { font: 'DejaVuSans', fontStyle: 'bold', fillColor: [241, 245, 249], textColor: [51, 65, 85] },
    });
  } else if (reportType === 'team') {
    const rows = computeRepLeaderboard(liveDeals, teamMembers, currency, stages);
    autoTable(doc, {
      startY: y,
      head: [['Rep', 'Role', 'Won', 'Win Rate', 'Avg Deal', 'Won Revenue']],
      body:
        rows.length > 0
          ? rows.map((r) => [
              r.repName,
              r.role,
              String(r.wonCount),
              `${r.winRate}%`,
              formatCurrency(r.avgDealSize, currency),
              formatCurrency(r.wonRevenue, currency),
            ])
          : [['No team records available.', '—', '0', '0%', '—', '—']],
      margin: { left: 14, right: 14 },
      styles: { font: 'DejaVuSans', fontSize: 8.5, cellPadding: 2.8 },
      headStyles: { font: 'DejaVuSans', fontStyle: 'bold', fillColor: [241, 245, 249], textColor: [51, 65, 85] },
    });
  }

  const filename = `${sanitizePdfFilenameSegment(workspaceName || 'Veylo_CRM', 'Veylo_CRM')}_${reportType}_${todayISO()}.pdf`;
  addPageFooters(doc, `${workspaceName || 'Veylo CRM'} · ${reportTitle} · Generated ${formatShortDate(todayISO())}`);
  return finalizePdfResult(doc, filename);
}

export async function downloadExecutiveReportPdf(params: {
  reportType: ExecutiveReportType;
  workspaceName: string;
  currency: CurrencyCode;
  deals: Deal[];
  stages: PipelineStageConfig[];
  contacts: Contact[];
  activities: Activity[];
  teamMembers: TeamMember[];
}): Promise<GeneratedPdfResult> {
  const result = await buildExecutiveReportPdf(params);
  result.doc.save(result.filename);
  return result;
}


