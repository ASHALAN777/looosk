import fs from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  WHATSAPP_MANUAL_SEND_NOTICE,
  buildWhatsAppLaunchUrl,
  formatWhatsAppContactDetails,
  formatWhatsAppDisplayPhone,
  normalizeWhatsAppPhone,
} from '../../src/lib/whatsapp';
import {
  buildExecutiveReportPdf,
  buildQuoteOrInvoicePdf,
  buildQuotePdfFilename,
} from '../../src/lib/pdfExport';
import type { Activity, Company, Contact, Deal, Quote, TeamMember } from '../../src/types/crm';

const now = new Date('2026-12-20T00:00:00.000Z');

describe('Phase 1 — Calling Removal, WhatsApp Helpers & Real Unicode PDF Exports', () => {
  it('completely removes LiveCallDock component and calling launchers while keeping historical Call activity type', async () => {
    await expect(
      fs.access(path.resolve(process.cwd(), 'src/components/LiveCallDock.tsx'))
    ).rejects.toThrow();

    const [topBarSrc, paletteSrc, crmTypesSrc] = await Promise.all([
      fs.readFile(path.resolve(process.cwd(), 'src/components/TopBar.tsx'), 'utf8'),
      fs.readFile(path.resolve(process.cwd(), 'src/components/CommandPaletteModal.tsx'), 'utf8'),
      fs.readFile(path.resolve(process.cwd(), 'src/types/crm.ts'), 'utf8'),
    ]);

    expect(topBarSrc).not.toContain('callDock');
    expect(topBarSrc).not.toContain('Live Call');
    expect(paletteSrc).not.toContain('onOpenCallDock');
    expect(paletteSrc).not.toContain('act_call_dock');
    expect(crmTypesSrc).toContain("'Call'");
  });

  it('formats international WhatsApp phones, builds manual wa.me links, and handles missing phones', () => {
    expect(normalizeWhatsAppPhone('(415) 555-0192', '+1')).toBe('14155550192');
    expect(normalizeWhatsAppPhone('09876543210', '+91')).toBe('919876543210');
    expect(formatWhatsAppDisplayPhone('9876543210', '+91')).toBe('+91 98765 43210');
    expect(formatWhatsAppDisplayPhone('', '+1')).toBeNull();
    expect(buildWhatsAppLaunchUrl({ phone: '', message: 'Hello' })).toBeNull();

    const waUrl = buildWhatsAppLaunchUrl({
      phone: '+91 98765-43210',
      message: 'Namaste {{firstName}}, invoice attached!',
      tokens: { firstName: 'Aarav' },
    });
    expect(waUrl).toContain('https://wa.me/919876543210?text=');
    expect(decodeURIComponent(waUrl!.split('?text=')[1])).toContain('Namaste Aarav');
    expect(WHATSAPP_MANUAL_SEND_NOTICE.toLowerCase()).toContain('manually');
    expect(WHATSAPP_MANUAL_SEND_NOTICE.toLowerCase()).toContain('never sends automated');

    const details = formatWhatsAppContactDetails({
      firstName: 'Aarav',
      lastName: 'Mehta',
      companyName: 'Mehta Exports Pvt Ltd',
      jobTitle: 'Founder',
      email: 'aarav@mehtaexports.in',
      phone: '9876543210',
      defaultCountryCode: '+91',
    });
    expect(details).toContain('Aarav Mehta');
    expect(details).toContain('Founder · Mehta Exports Pvt Ltd');
    expect(details).toContain('Phone: +91 98765 43210');
    expect(details).toContain('Email: aarav@mehtaexports.in');
  });

  it('generates genuine downloadable Quote & Invoice PDFs with INR ₹ symbol and Unicode characters and writes sample binaries', async () => {
    const sampleInvoice: Quote = {
      id: 'qt_inr_test',
      ownerId: 'uid_owner',
      ownerName: 'Founder',
      kind: 'Invoice',
      number: 'INV-2026-004',
      title: 'Enterprise Onboarding — Café & Logistics Suite',
      dealId: 'deal_1',
      dealTitle: 'Mehta Exports Rollout',
      companyId: 'cmp_1',
      companyName: 'Acme Corp & Co.',
      contactId: 'cnt_1',
      contactName: 'Ananya Sharma',
      status: 'Sent',
      currencyCode: 'INR',
      issueDate: '2026-12-20',
      dueDate: '2027-01-03',
      taxRate: 18,
      discount: 5000,
      notes: 'NEFT / UPI settlement due within 14 days. All figures inclusive of GST (₹).',
      total: 145000,
      items: Array.from({ length: 18 }, (_, i) => ({
        id: `qi_${i}`,
        description: `Module ${i + 1}: Multi-currency BYOS Vault & Unicode Reporting (₹ / € / £ — Café Edition) with extended implementation scope details that wrap cleanly across lines.`,
        quantity: 1,
        unitPrice: i === 0 ? 65000 : 5000,
      })),
      createdAt: now,
      updatedAt: now,
    };

    const contact: Contact = {
      id: 'cnt_1',
      ownerId: 'uid_owner',
      firstName: 'Ananya',
      lastName: 'Sharma',
      email: 'ananya@acme.in',
      phone: '+91 98765 43210',
      jobTitle: 'VP Operations',
      companyId: 'cmp_1',
      companyName: 'Acme Corp & Co.',
      lifecycleStage: 'Customer',
      leadStatus: 'Connected',
      leadScore: 90,
      source: 'Inbound Form',
      tags: [],
      ownerName: 'Founder',
      lastContactedAt: '2026-12-19',
      customValues: {},
      notes: '',
      createdAt: now,
      updatedAt: now,
    };
    const company: Company = {
      id: 'cmp_1',
      ownerId: 'uid_owner',
      name: 'Acme Corp & Co.',
      domain: 'acme.in',
      industry: 'Logistics',
      size: '51-200',
      phone: '+91 80 4000 1000',
      city: 'Bengaluru',
      country: 'India',
      annualRevenue: 50000000,
      accountType: 'Customer',
      ownerName: 'Founder',
      notes: '',
      customValues: {},
      createdAt: now,
      updatedAt: now,
    };

    expect(buildQuotePdfFilename(sampleInvoice)).toBe('INV-2026-004_Acme_Corp_&_Co..pdf');

    const pdf = await buildQuoteOrInvoicePdf({
      quote: sampleInvoice,
      workspaceName: 'Veylo Advisory India Pvt Ltd',
      baseCurrency: 'INR',
      contact,
      company,
      approvalRecord: { fullName: 'Ananya Sharma', approvedAt: '2026-12-19' },
    });

    const headerAscii = Buffer.from(pdf.bytes.slice(0, 8)).toString('ascii');
    expect(headerAscii.startsWith('%PDF-1.')).toBe(true);
    expect(pdf.bytes.byteLength).toBeGreaterThan(20_000); // includes embedded DejaVuSans font
    expect(pdf.doc.getNumberOfPages()).toBeGreaterThanOrEqual(2);

    await fs.writeFile('/tmp/veylo-sample-invoice.pdf', pdf.bytes);

    // Also test empty line-items quote does not crash
    const emptyQuote: Quote = {
      ...sampleInvoice,
      id: 'qt_empty',
      kind: 'Quote',
      number: 'QT-2026-001',
      items: [],
      discount: 0,
      notes: '',
      total: 0,
    };
    const emptyPdf = await buildQuoteOrInvoicePdf({
      quote: emptyQuote,
      workspaceName: 'Test Workspace',
      baseCurrency: 'USD',
    });
    expect(Buffer.from(emptyPdf.bytes.slice(0, 8)).toString('ascii').startsWith('%PDF-1.')).toBe(true);
  });

  it('generates genuine multi-page Executive Report PDF with empty and populated datasets', async () => {
    const emptyReport = await buildExecutiveReportPdf({
      reportType: 'executive',
      workspaceName: 'Empty Workspace',
      currency: 'USD',
      deals: [],
      contacts: [],
      activities: [],
      teamMembers: [],
    });
    expect(Buffer.from(emptyReport.bytes.slice(0, 8)).toString('ascii').startsWith('%PDF-1.')).toBe(true);

    const deals: Deal[] = Array.from({ length: 24 }, (_, i) => ({
      id: `d_${i}`,
      ownerId: 'uid_owner',
      ownerName: 'Priya Nair',
      pipelineId: 'pipe_sales',
      title: `Enterprise Rollout #${i + 1} — Café ₹ Plan`,
      value: 250000 + i * 10000,
      currencyCode: 'INR',
      stage: i % 3 === 0 ? 'Closed Won' : 'Proposal',
      status: i % 3 === 0 ? 'Won' : i % 5 === 0 ? 'Lost' : 'Open',
      priority: 'Medium',
      lostReason: i % 5 === 0 ? 'Budget cycle delayed' : '',
      probability: i % 3 === 0 ? 100 : 60,
      expectedCloseDate: '2026-12-30',
      companyId: 'cmp_1',
      companyName: 'Bharat Freight Ltd',
      contactId: 'cnt_1',
      contactName: 'Rohan Iyer',
      source: 'Inbound Form',
      customValues: {},
      notes: '',
      createdAt: now,
      updatedAt: now,
    }));

    const team: TeamMember[] = [
      {
        id: 'tm_1',
        ownerId: 'uid_owner',
        name: 'Priya Nair',
        email: 'priya@example.in',
        role: 'Sales Rep',
        monthlyQuota: 1000000,
        active: true,
        createdAt: now,
        updatedAt: now,
      },
    ];
    const activities: Activity[] = [];
    const contacts: Contact[] = [];

    const populated = await buildExecutiveReportPdf({
      reportType: 'executive',
      workspaceName: 'Veylo India HQ',
      currency: 'INR',
      deals,
      contacts,
      activities,
      teamMembers: team,
    });
    expect(Buffer.from(populated.bytes.slice(0, 8)).toString('ascii').startsWith('%PDF-1.')).toBe(true);
    expect(populated.doc.getNumberOfPages()).toBeGreaterThanOrEqual(2);
    await fs.writeFile('/tmp/veylo-sample-report.pdf', populated.bytes);
  });
});
