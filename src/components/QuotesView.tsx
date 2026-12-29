import React, { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  Bell,
  BookmarkPlus,
  Check,
  CheckCircle2,
  Copy,
  Download,
  FileText,
  Loader2,
  Lock,
  Mail,
  MessageSquare,
  Plus,
  Printer,
  Search,
  Send,
  Share2,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import { CrmActions, computeQuoteTotal } from '../hooks/useCrmData';
import {
  AiJobError,
  AiJobStatusResponse,
  submitAndPollAiJob,
} from '../lib/aiJobClient';
import { ByosConnectionState } from '../lib/byosFiles';
import { createEmailProvider } from '../lib/emailProviders';
import { listEmailSenders, sendEmailWithSender } from '../lib/emailSendersClient';
import { AccessibleDialog } from './AccessibleDialog';
import { AiProgressPanel } from './AiProgressPanel';
import { PublicShareQuoteModal } from './PublicShareQuoteModal';
import { RecordAttachmentsPanel } from './RecordAttachmentsPanel';
import { SectionHeader } from './SectionHeader';
import {
  WHATSAPP_MANUAL_SEND_NOTICE,
  buildWhatsAppLaunchUrl,
  formatWhatsAppContactDetails,
  formatWhatsAppDisplayPhone,
} from '../lib/whatsapp';
import {
  AttachmentOrphanRecoveryRecord,
  Company,
  Contact,
  CrmFileLink,
  CurrencyCode,
  DEFAULT_SERVICE_CATALOG,
  Deal,
  EmailProviderId,
  EmailSenderAccountPublic,
  ExchangeRateSnapshot,
  FIELD_LIMITS,
  QUOTE_STATUSES,
  Quote,
  QuoteKind,
  QuoteLineItem,
  QuoteStatus,
  ServiceCatalogItem,
} from '../types/crm';
import { CurrencySelector } from './CurrencySelector';
import { FxSnapshotField } from './FxSnapshotField';
import {
  convertToBaseCurrency,
  getBaselineRateToBase,
  getCurrencyPlaceholder,
  getCurrencyStep,
  normalizeCurrencyCode,
  roundCurrencyAmount,
} from '../utils/currency';
import { fetchExchangeRateToBase } from '../utils/fxRates';
import {
  formatCurrency,
  formatShortDate,
  generateRecordId,
  normalizeDateInputValue,
  offsetDaysISO,
  todayISO,
} from '../utils/formatters';
import { SelectedRecord } from './RecordDetailDrawer';

interface QuotesViewProps {
  quotes: Quote[];
  deals: Deal[];
  contacts: Contact[];
  companies: Company[];
  serviceCatalog?: ServiceCatalogItem[];
  currency: CurrencyCode;
  workspaceName: string;
  actions: CrmActions;
  onSelectRecord: (record: SelectedRecord) => void;
  defaultDealIdToCreate?: string | null;
  onClearDefaultDeal?: () => void;
  activeEmailProvider?: EmailProviderId;
  workspaceId?: string;
  emailSenders?: EmailSenderAccountPublic[];
  aiLocked?: boolean;
  aiEnabled?: boolean;
  onOpenAiSettings?: () => void;
  isDemoMode?: boolean;
  onRequireAuth?: (featureName: string) => void;
  fileLinks?: CrmFileLink[];
  byosConnectionState?: ByosConnectionState;
  attachmentOrphans?: AttachmentOrphanRecoveryRecord[];
  currentUid?: string;
  isCompanyAdmin?: boolean;
  onNavigateSettings?: () => void;
  canExportReports?: boolean;
}

type FilterTab = 'All' | 'Quote' | 'Invoice' | 'Overdue' | 'Paid';
type PreviewMode = 'internal' | 'client';
type NudgeChannel = 'Email' | 'WhatsApp' | 'SMS';

export const QuotesView: React.FC<QuotesViewProps> = ({
  quotes,
  deals,
  contacts,
  companies,
  serviceCatalog,
  currency,
  workspaceName,
  actions,
  onSelectRecord,
  defaultDealIdToCreate = null,
  onClearDefaultDeal,
  activeEmailProvider = 'gmail',
  workspaceId,
  emailSenders: propEmailSenders,
  aiLocked = false,
  aiEnabled = true,
  onOpenAiSettings,
  isDemoMode = false,
  onRequireAuth,
  fileLinks = [],
  byosConnectionState,
  attachmentOrphans = [],
  currentUid = 'local',
  isCompanyAdmin = true,
  onNavigateSettings,
  canExportReports = true,
}) => {
  const aiDisabledByOptIn = !isDemoMode && !aiEnabled;
  const effectiveQuoteAiLocked = isDemoMode ? false : aiDisabledByOptIn;
  const [exportNotice, setExportNotice] = useState<string | null>(null);
  const [aiProgress, setAiProgress] = useState<AiJobStatusResponse | null>(null);
  const [filterTab, setFilterTab] = useState<FilterTab>('All');
  const [searchQuery, setSearchQuery] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [visibleCount, setVisibleCount] = useState(50);
  const [previewQuote, setPreviewQuote] = useState<Quote | null>(null);
  const [previewMode, setPreviewMode] = useState<PreviewMode>('internal');
  const [clientSignedName, setClientSignedName] = useState('');
  const [signingProposal, setSigningProposal] = useState(false);

  const [editorOpen, setEditorOpen] = useState(false);
  const [editingQuote, setEditingQuote] = useState<Quote | null>(null);
  const [sharingQuote, setSharingQuote] = useState<Quote | null>(null);

  // Saved Service Catalog (backed strictly by workspace BYOS / IndexedDB state)
  const [catalog, setCatalog] = useState<ServiceCatalogItem[]>(() =>
    serviceCatalog && serviceCatalog.length > 0 ? serviceCatalog : DEFAULT_SERVICE_CATALOG
  );

  // 1-Line AI Quote Builder state
  const [aiPrompt, setAiPrompt] = useState('');
  const [aiGenerating, setAiGenerating] = useState(false);
  const [aiError, setAiError] = useState<string | null>(null);

  // Payment Nudge Modal state
  const [nudgeQuote, setNudgeQuote] = useState<Quote | null>(null);
  const [nudgeChannel, setNudgeChannel] = useState<NudgeChannel>('Email');
  const [nudgeSubject, setNudgeSubject] = useState('');
  const [nudgeBody, setNudgeBody] = useState('');
  const [nudgeCopied, setNudgeCopied] = useState<'message' | 'phone' | 'details' | null>(null);
  const [downloadingPdfId, setDownloadingPdfId] = useState<string | null>(null);
  const [loggingNudge, setLoggingNudge] = useState(false);
  const [nudgeConfirmEmailSend, setNudgeConfirmEmailSend] = useState(false);
  const [nudgeSendingEmail, setNudgeSendingEmail] = useState(false);
  const [nudgeEmailFeedback, setNudgeEmailFeedback] = useState<string | null>(null);
  const [nudgeAttachPdf, setNudgeAttachPdf] = useState(true);
  const [fetchedSenders, setFetchedSenders] = useState<EmailSenderAccountPublic[]>([]);
  const [selectedNudgeSenderId, setSelectedNudgeSenderId] = useState<string>('');

  useEffect(() => {
    if (propEmailSenders || isDemoMode || !workspaceId) return;
    let active = true;
    void listEmailSenders(workspaceId)
      .then((rows) => {
        if (active) setFetchedSenders(rows);
      })
      .catch(() => {
        // Non-fatal fallback
      });
    return () => {
      active = false;
    };
  }, [propEmailSenders, isDemoMode, workspaceId]);

  const emailSenders = propEmailSenders ?? fetchedSenders;
  const usableEmailSenders = useMemo(
    () => emailSenders.filter((s) => s.status === 'connected'),
    [emailSenders]
  );

  useEffect(() => {
    if (selectedNudgeSenderId && usableEmailSenders.some((s) => s.id === selectedNudgeSenderId)) return;
    const def = usableEmailSenders.find((s) => s.isDefault) || usableEmailSenders[0];
    setSelectedNudgeSenderId(def ? def.id : '');
  }, [usableEmailSenders, selectedNudgeSenderId]);

  const activeNudgeSender = useMemo(
    () => usableEmailSenders.find((s) => s.id === selectedNudgeSenderId) || null,
    [usableEmailSenders, selectedNudgeSenderId]
  );

  const workspaceBase = normalizeCurrencyCode(currency, 'USD');

  // Builder state
  const [kind, setKind] = useState<QuoteKind>('Quote');
  const [number, setNumber] = useState('');
  const [title, setTitle] = useState('');
  const [dealId, setDealId] = useState('');
  const [companyId, setCompanyId] = useState('');
  const [contactId, setContactId] = useState('');
  const [status, setStatus] = useState<QuoteStatus>('Draft');
  const [quoteCurrency, setQuoteCurrency] = useState<string>(workspaceBase);
  const [fxSnapshot, setFxSnapshot] = useState<ExchangeRateSnapshot | null>(null);
  const [fxSource, setFxSource] = useState<
    'live-cached' | 'offline-reference' | 'manual' | 'frozen'
  >('live-cached');
  const [loadingFx, setLoadingFx] = useState(false);
  const manualRateEditedRef = useRef(false);
  const fxRequestCounterRef = useRef(0);
  const [issueDate, setIssueDate] = useState(todayISO());
  const [dueDate, setDueDate] = useState(offsetDaysISO(14));
  const [taxRate, setTaxRate] = useState('0');
  const [discount, setDiscount] = useState('0');
  const [notes, setNotes] = useState('');
  const [items, setItems] = useState<QuoteLineItem[]>([
    { id: generateRecordId('qi'), description: 'Service Deliverable', quantity: 1, unitPrice: 1500 },
  ]);
  const [saving, setSaving] = useState(false);

  const loadRateForQuoteCurrency = async (nextCurrency: string, forceRefresh = false) => {
    const normalizedNext = normalizeCurrencyCode(nextCurrency, workspaceBase);
    if (normalizedNext === workspaceBase && !forceRefresh) {
      setFxSnapshot(null);
      setLoadingFx(false);
      return;
    }
    manualRateEditedRef.current = false;
    const reqId = ++fxRequestCounterRef.current;
    setFxSnapshot({
      rateToBase: getBaselineRateToBase(normalizedNext, workspaceBase),
      baseCurrency: workspaceBase,
      capturedAt: new Date().toISOString(),
    });
    setFxSource('offline-reference');
    setLoadingFx(true);
    try {
      const res = await fetchExchangeRateToBase(normalizedNext, workspaceBase, { forceRefresh });
      if (reqId !== fxRequestCounterRef.current || manualRateEditedRef.current) return;
      setFxSnapshot({
        rateToBase: res.rateToBase,
        baseCurrency: res.baseCurrency,
        capturedAt: res.capturedAt,
      });
      setFxSource(res.source);
    } finally {
      if (reqId === fxRequestCounterRef.current) {
        setLoadingFx(false);
      }
    }
  };

  const handleQuoteCurrencyChange = (nextCode: string) => {
    const normalizedNext = normalizeCurrencyCode(nextCode, workspaceBase);
    setQuoteCurrency(normalizedNext);
    if (
      editingQuote?.exchangeRateSnapshot &&
      normalizeCurrencyCode(editingQuote.currencyCode, workspaceBase) === normalizedNext
    ) {
      manualRateEditedRef.current = false;
      fxRequestCounterRef.current += 1;
      setFxSnapshot(editingQuote.exchangeRateSnapshot);
      setFxSource('frozen');
      setLoadingFx(false);
      return;
    }
    if (normalizedNext === workspaceBase) {
      fxRequestCounterRef.current += 1;
      setFxSnapshot(null);
      setLoadingFx(false);
      return;
    }
    void loadRateForQuoteCurrency(normalizedNext, false);
  };

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedQuery(searchQuery);
      setVisibleCount(50);
    }, 150);
    return () => window.clearTimeout(timer);
  }, [searchQuery]);

  useEffect(() => {
    if (serviceCatalog && serviceCatalog.length > 0) {
      setCatalog(serviceCatalog);
    }
  }, [serviceCatalog]);

  const openCreateModal = (presetDealId?: string) => {
    const linkedDeal = presetDealId ? deals.find((d) => d.id === presetDealId) : undefined;
    const initCurr = linkedDeal?.currencyCode
      ? normalizeCurrencyCode(linkedDeal.currencyCode, workspaceBase)
      : workspaceBase;
    setEditingQuote(null);
    setKind('Quote');
    setNumber(`QT-${Math.floor(1000 + Math.random() * 8999)}`);
    setTitle(linkedDeal ? `${linkedDeal.title} Proposal` : '');
    setDealId(linkedDeal?.id || '');
    setCompanyId(linkedDeal?.companyId || '');
    setContactId(linkedDeal?.contactId || '');
    setStatus('Draft');
    setQuoteCurrency(initCurr);
    if (initCurr !== workspaceBase) {
      if (
        linkedDeal?.exchangeRateSnapshot &&
        normalizeCurrencyCode(linkedDeal.exchangeRateSnapshot.baseCurrency, workspaceBase) ===
          workspaceBase
      ) {
        setFxSnapshot(linkedDeal.exchangeRateSnapshot);
        setFxSource('frozen');
        setLoadingFx(false);
      } else {
        void loadRateForQuoteCurrency(initCurr, false);
      }
    } else {
      fxRequestCounterRef.current += 1;
      setFxSnapshot(null);
      setLoadingFx(false);
    }
    setIssueDate(todayISO());
    setDueDate(offsetDaysISO(14));
    setTaxRate('0');
    setDiscount('0');
    setNotes('Payment due within 14 days of acceptance.');
    setAiPrompt('');
    setAiError(null);
    setItems([
      {
        id: generateRecordId('qi'),
        description: linkedDeal ? linkedDeal.title : 'Primary Package / Deliverable',
        quantity: 1,
        unitPrice: roundCurrencyAmount(linkedDeal?.value || 1500, initCurr),
      },
    ]);
    setEditorOpen(true);
  };

  const openEditModal = (q: Quote) => {
    if (q.status === 'Paid') return;
    const initCurr = normalizeCurrencyCode(q.currencyCode || workspaceBase, workspaceBase);
    manualRateEditedRef.current = false;
    fxRequestCounterRef.current += 1;
    setEditingQuote(q);
    setKind(q.kind);
    setNumber(q.number);
    setTitle(q.title);
    setDealId(q.dealId);
    setCompanyId(q.companyId);
    setContactId(q.contactId);
    setStatus(q.status);
    setQuoteCurrency(initCurr);
    setFxSnapshot(q.exchangeRateSnapshot || null);
    setFxSource(q.exchangeRateSnapshot ? 'frozen' : 'live-cached');
    setLoadingFx(false);
    setIssueDate(normalizeDateInputValue(q.issueDate));
    setDueDate(normalizeDateInputValue(q.dueDate));
    setTaxRate(String(q.taxRate));
    setDiscount(String(q.discount));
    setNotes(q.notes);
    setAiPrompt('');
    setAiError(null);
    setItems(
      q.items.length > 0
        ? q.items.map((i) => ({ ...i }))
        : [{ id: generateRecordId('qi'), description: 'Item', quantity: 1, unitPrice: 0 }]
    );
    setEditorOpen(true);
  };

  useEffect(() => {
    if (defaultDealIdToCreate) {
      openCreateModal(defaultDealIdToCreate);
      onClearDefaultDeal?.();
    }
  }, [defaultDealIdToCreate]);

  const buildNudgeMessage = (q: Quote, channel: NudgeChannel) => {
    const firstName = q.contactName?.split(' ')[0] || 'there';
    const qCurr = q.currencyCode || currency;
    const amount = formatCurrency(q.total, qCurr);
    const due = formatShortDate(q.dueDate);
    const overdueTag = q.status === 'Overdue' ? 'is now past due' : `is due on ${due}`;
    setNudgeSubject(`Friendly reminder: ${q.kind} ${q.number} (${amount})`);
    if (channel === 'Email') {
      setNudgeBody(
        `Hi ${firstName},\n\nHope your week is going well! Quick friendly reminder that ${q.kind.toLowerCase()} ${q.number} for "${q.title}" (${amount}) ${overdueTag}.\n\nLet me know if you need a fresh copy or have any questions before settling.\n\nBest,\n${workspaceName}`
      );
    } else {
      setNudgeBody(
        `Hi ${firstName} — quick friendly nudge from ${workspaceName}: ${q.kind} ${q.number} (${amount}) for "${q.title}" ${overdueTag}. Happy to resend the PDF if needed!`
      );
    }
  };

  const openNudgeModal = (q: Quote) => {
    setNudgeQuote(q);
    setNudgeChannel('Email');
    setNudgeCopied(null);
    setNudgeConfirmEmailSend(false);
    setNudgeEmailFeedback(null);
    buildNudgeMessage(q, 'Email');
  };

  const handleGenerateAiQuote = async () => {
    if (!aiPrompt.trim()) return;
    if (isDemoMode) {
      const matchedDeal = deals.find((d) => d.id === dealId);
      const rateToBase =
        quoteCurrency === workspaceBase
          ? 1
          : fxSnapshot?.rateToBase && fxSnapshot.rateToBase > 0
            ? fxSnapshot.rateToBase
            : getBaselineRateToBase(quoteCurrency, workspaceBase);
      const convertDemoPrice = (baseAmount: number) =>
        roundCurrencyAmount(baseAmount / (rateToBase || 1), quoteCurrency);
      setTitle(matchedDeal ? `${matchedDeal.title} Proposal (Sample AI)` : 'Growth Retainer Proposal (Sample AI)');
      setNotes('Sample AI Demo Output — Sign up to enter your own API key for live custom quote generation.');
      setTaxRate('8');
      setItems([
        {
          id: generateRecordId('qi'),
          description: `Discovery & Architecture (${aiPrompt.trim().slice(0, 40)})`,
          quantity: 1,
          unitPrice: convertDemoPrice(1800),
        },
        {
          id: generateRecordId('qi'),
          description: 'Core Implementation & Launch Setup',
          quantity: 1,
          unitPrice: convertDemoPrice(2400),
        },
        {
          id: generateRecordId('qi'),
          description: '30-Day Post-Launch Optimization',
          quantity: 1,
          unitPrice: convertDemoPrice(950),
        },
      ]);
      setAiError(null);
      return;
    }
    if (effectiveQuoteAiLocked) return;
    setAiGenerating(true);
    setAiError(null);
    try {
      const matchedDeal = deals.find((d) => d.id === dealId);
      const matchedCompany = companies.find((c) => c.id === companyId);
      const isInvoice = kind === 'Invoice';
      const outcome = await submitAndPollAiJob<{
        title?: string;
        notes?: string;
        taxRate?: number;
        items?: Array<{ description?: string; quantity?: number; unitPrice?: number }>;
      }>({
        endpoint: isInvoice ? '/api/ai/generate-invoice' : '/api/ai/generate-quote',
        body: isInvoice
          ? {
              brief: aiPrompt.trim(),
              currency: quoteCurrency,
              clientName: matchedCompany?.name || '',
            }
          : {
              prompt: aiPrompt.trim(),
              currency: quoteCurrency,
              dealTitle: matchedDeal?.title || '',
              clientName: matchedCompany?.name || '',
            },
        onProgress: (st) => setAiProgress(st),
      });
      const data = outcome.result || {};
      setAiProgress(null);
      if (data.title) setTitle(String(data.title));
      if (data.notes) setNotes(String(data.notes));
      if (typeof data.taxRate === 'number' && !Number.isNaN(data.taxRate)) {
        setTaxRate(String(Math.max(0, Math.min(100, data.taxRate))));
      }
      if (Array.isArray(data.items) && data.items.length > 0) {
        setItems(
          data.items.map((item) => ({
            id: generateRecordId('qi'),
            description: String(item.description || 'Service Item'),
            quantity: Math.max(1, Math.round(Number(item.quantity) || 1)),
            unitPrice: roundCurrencyAmount(
              Math.max(0, Number(item.unitPrice) || 0),
              quoteCurrency
            ),
          }))
        );
      }
    } catch (err) {
      if (err instanceof AiJobError) {
        setAiError(err.message);
        if (err.job) setAiProgress(err.job);
      } else {
        setAiError(
          err instanceof Error
            ? err.message
            : `Unable to generate ${kind === 'Invoice' ? 'invoice' : 'quote'} items.`
        );
      }
    } finally {
      setAiGenerating(false);
    }
  };

  const handleSaveItemToCatalog = (item: QuoteLineItem) => {
    const desc = item.description.trim();
    if (!desc) return;
    if (catalog.some((c) => c.description.toLowerCase() === desc.toLowerCase())) {
      return;
    }
    const baseUnitPrice =
      quoteCurrency === workspaceBase
        ? roundCurrencyAmount(item.unitPrice, workspaceBase)
        : roundCurrencyAmount(item.unitPrice * activeRateToBase, workspaceBase);
    const next: ServiceCatalogItem[] = [
      { id: generateRecordId('cat'), description: desc, unitPrice: baseUnitPrice },
      ...catalog,
    ].slice(0, 20);
    setCatalog(next);
    void actions.updateServiceCatalog(next);
  };

  const handleClientApproveProposal = async (q: Quote) => {
    setSigningProposal(true);
    try {
      await actions.updateQuoteStatus(q.id, 'Accepted');
      const signer = clientSignedName.trim() || q.contactName || q.companyName || 'Client';
      const qCurr = q.currencyCode || currency;
      await actions.createActivity({
        type: 'Note',
        subject: `Proposal ${q.number} accepted by ${signer}`,
        body: `${signer} approved ${q.kind} ${q.number} ("${q.title}") for ${formatCurrency(q.total, qCurr)}.`,
        status: 'Completed',
        priority: 'High',
        dueDate: todayISO(),
        outcome: 'Client Approved',
        contactId: q.contactId,
        contactName: q.contactName,
        companyId: q.companyId,
        companyName: q.companyName,
        dealId: q.dealId,
        dealTitle: q.dealTitle,
      });
      setPreviewQuote({ ...q, status: 'Accepted' });
      setClientSignedName('');
    } finally {
      setSigningProposal(false);
    }
  };

  const handleLogNudgeSent = async () => {
    if (!nudgeQuote) return;
    setLoggingNudge(true);
    try {
      await actions.createActivity({
        type: nudgeChannel,
        subject: `Payment reminder sent for ${nudgeQuote.number}`,
        body: nudgeBody,
        status: 'Completed',
        priority: 'Medium',
        dueDate: todayISO(),
        outcome: `Sent ${nudgeChannel} payment nudge`,
        contactId: nudgeQuote.contactId,
        contactName: nudgeQuote.contactName,
        companyId: nudgeQuote.companyId,
        companyName: nudgeQuote.companyName,
        dealId: nudgeQuote.dealId,
        dealTitle: nudgeQuote.dealTitle,
      });
      setNudgeQuote(null);
    } finally {
      setLoggingNudge(false);
    }
  };

  const handleConfirmedNudgeEmailSend = async () => {
    if (isDemoMode) {
      onRequireAuth?.('Live Email & WhatsApp Outreach');
      return;
    }
    if (!nudgeQuote || !nudgeContact?.email) return;
    setNudgeSendingEmail(true);
    setNudgeEmailFeedback(null);
    try {
      let viaLabel = '';
      if (activeNudgeSender) {
        let attachments:
          | Array<{ filename: string; mimeType: string; contentBase64: string }>
          | undefined;
        if (nudgeAttachPdf) {
          const { buildQuoteOrInvoicePdf } = await import('../lib/pdfExport');
          const pdf = await buildQuoteOrInvoicePdf({
            quote: nudgeQuote,
            workspaceName,
            baseCurrency: currency,
            contact: nudgeContact,
            company: companies.find((c) => c.id === nudgeQuote.companyId),
          });
          attachments = [
            {
              filename: pdf.filename,
              mimeType: 'application/pdf',
              contentBase64: pdf.base64,
            },
          ];
        }
        const sent = await sendEmailWithSender({
          workspaceId,
          senderId: activeNudgeSender.id,
          to: nudgeContact.email,
          subject: nudgeSubject,
          body: nudgeBody,
          fromName: workspaceName,
          attachments,
        });
        viaLabel = `${activeNudgeSender.label} (${sent.senderEmail})`;
      } else {
        const provider = createEmailProvider(activeEmailProvider);
        await provider.sendEmail({
          to: nudgeContact.email,
          subject: nudgeSubject,
          body: nudgeBody,
          fromName: workspaceName,
        });
        viaLabel = provider.label;
      }
      await actions.createActivity({
        type: 'Email',
        subject: `Payment reminder sent for ${nudgeQuote.number}`,
        body: nudgeBody,
        status: 'Completed',
        priority: 'Medium',
        dueDate: todayISO(),
        outcome: `Sent directly via ${viaLabel}`,
        contactId: nudgeQuote.contactId,
        contactName: nudgeQuote.contactName,
        companyId: nudgeQuote.companyId,
        companyName: nudgeQuote.companyName,
        dealId: nudgeQuote.dealId,
        dealTitle: nudgeQuote.dealTitle,
      });
      setNudgeConfirmEmailSend(false);
      setNudgeEmailFeedback(
        `Email sent via ${viaLabel}${activeNudgeSender && nudgeAttachPdf ? ' with PDF attached' : ''} and logged to timeline.`
      );
    } catch (err) {
      setNudgeEmailFeedback(
        err instanceof Error ? err.message : 'Unable to send email through selected provider.'
      );
    } finally {
      setNudgeSendingEmail(false);
    }
  };

  const metrics = useMemo(() => {
    const toBase = (q: Quote) =>
      convertToBaseCurrency(q.total, q.currencyCode, q.exchangeRateSnapshot, currency).baseAmount;
    const activeQuotes = quotes.filter(
      (q) => q.kind === 'Quote' && (q.status === 'Draft' || q.status === 'Sent' || q.status === 'Accepted')
    );
    const outstandingInvoices = quotes.filter(
      (q) => q.kind === 'Invoice' && (q.status === 'Sent' || q.status === 'Overdue')
    );
    const paid = quotes.filter((q) => q.status === 'Paid');
    const overdue = quotes.filter((q) => q.status === 'Overdue');
    return {
      quotesTotal: roundCurrencyAmount(activeQuotes.reduce((s, q) => s + toBase(q), 0), currency),
      quotesCount: activeQuotes.length,
      outstandingTotal: roundCurrencyAmount(
        outstandingInvoices.reduce((s, q) => s + toBase(q), 0),
        currency
      ),
      outstandingCount: outstandingInvoices.length,
      paidTotal: roundCurrencyAmount(paid.reduce((s, q) => s + toBase(q), 0), currency),
      paidCount: paid.length,
      overdueTotal: roundCurrencyAmount(overdue.reduce((s, q) => s + toBase(q), 0), currency),
      overdueCount: overdue.length,
    };
  }, [quotes, currency]);

  const filteredQuotes = useMemo(() => {
    const q = debouncedQuery.trim().toLowerCase();
    return quotes.filter((item) => {
      if (filterTab === 'Quote' && item.kind !== 'Quote') return false;
      if (filterTab === 'Invoice' && item.kind !== 'Invoice') return false;
      if (filterTab === 'Overdue' && item.status !== 'Overdue') return false;
      if (filterTab === 'Paid' && item.status !== 'Paid') return false;
      if (
        q &&
        !`${item.number} ${item.title} ${item.companyName} ${item.contactName} ${item.dealTitle}`
          .toLowerCase()
          .includes(q)
      ) {
        return false;
      }
      return true;
    });
  }, [quotes, filterTab, debouncedQuery]);

  const visibleQuotes = useMemo(
    () => filteredQuotes.slice(0, visibleCount),
    [filteredQuotes, visibleCount]
  );

  const activeRateToBase =
    quoteCurrency === workspaceBase
      ? 1
      : fxSnapshot?.rateToBase && fxSnapshot.rateToBase > 0
        ? fxSnapshot.rateToBase
        : getBaselineRateToBase(quoteCurrency, workspaceBase);

  const liveSubtotal = useMemo(
    () =>
      roundCurrencyAmount(
        items.reduce((s, item) => s + item.quantity * item.unitPrice, 0),
        quoteCurrency
      ),
    [items, quoteCurrency]
  );
  const liveTotal = useMemo(
    () =>
      computeQuoteTotal(
        items,
        Number(taxRate) || 0,
        Number(discount) || 0,
        quoteCurrency
      ),
    [items, taxRate, discount, quoteCurrency]
  );

  const handleDealChange = (nextDealId: string) => {
    setDealId(nextDealId);
    const matched = deals.find((d) => d.id === nextDealId);
    if (matched) {
      if (!title.trim()) setTitle(`${matched.title} Quote`);
      if (matched.companyId) setCompanyId(matched.companyId);
      if (matched.contactId) setContactId(matched.contactId);
      if (!editingQuote && matched.currencyCode) {
        handleQuoteCurrencyChange(matched.currencyCode);
      }
    }
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!title.trim()) return;
    setSaving(true);
    try {
      const matchedDeal = deals.find((d) => d.id === dealId);
      const matchedCompany = companies.find((c) => c.id === companyId);
      const matchedContact = contacts.find((c) => c.id === contactId);
      const roundedItems = items.map((item) => ({
        ...item,
        unitPrice: roundCurrencyAmount(Math.max(0, Number(item.unitPrice) || 0), quoteCurrency),
      }));
      const roundedDiscount = roundCurrencyAmount(Math.max(0, Number(discount) || 0), quoteCurrency);
      const cleanTax = Math.max(0, Math.min(100, Number(taxRate) || 0));
      const finalTotal = computeQuoteTotal(roundedItems, cleanTax, roundedDiscount, quoteCurrency);
      const normalizedSnapshot: ExchangeRateSnapshot | undefined =
        quoteCurrency === workspaceBase &&
        (!fxSnapshot ||
          normalizeCurrencyCode(fxSnapshot.baseCurrency, workspaceBase) === workspaceBase)
          ? undefined
          : fxSnapshot || {
              rateToBase: getBaselineRateToBase(quoteCurrency, workspaceBase),
              baseCurrency: workspaceBase,
              capturedAt: new Date().toISOString(),
            };
      const payload = {
        number:
          number.trim() || `${kind === 'Invoice' ? 'INV' : 'QT'}-${Date.now().toString().slice(-4)}`,
        kind,
        title: title.trim(),
        dealId: matchedDeal?.id || '',
        dealTitle: matchedDeal?.title || '',
        companyId: matchedCompany?.id || '',
        companyName: matchedCompany?.name || '',
        contactId: matchedContact?.id || '',
        contactName: matchedContact
          ? `${matchedContact.firstName} ${matchedContact.lastName}`
          : '',
        status,
        currencyCode: quoteCurrency,
        ...(normalizedSnapshot ? { exchangeRateSnapshot: normalizedSnapshot } : {}),
        issueDate,
        dueDate,
        taxRate: cleanTax,
        discount: roundedDiscount,
        items: roundedItems,
        total: finalTotal,
        notes: notes.trim(),
      };
      if (editingQuote) {
        await actions.updateQuote(editingQuote.id, payload);
      } else {
        await actions.createQuote(payload);
      }
      setEditorOpen(false);
    } finally {
      setSaving(false);
    }
  };

  const statusTextClass = (s: QuoteStatus) => {
    if (s === 'Paid') return 'text-emerald-700 dark:text-emerald-400 font-semibold';
    if (s === 'Overdue') return 'text-red-700 dark:text-rose-400 font-semibold';
    if (s === 'Accepted') return 'text-blue-700 dark:text-blue-400 font-medium';
    if (s === 'Sent') return 'text-amber-700 dark:text-amber-400 font-medium';
    return 'text-slate-600 dark:text-slate-300';
  };

  const nudgeContact = nudgeQuote
    ? contacts.find((c) => c.id === nudgeQuote.contactId)
    : undefined;
  const nudgeCompany = nudgeQuote
    ? companies.find((c) => c.id === nudgeQuote.companyId)
    : undefined;
  const nudgePhoneDigits = (nudgeContact?.phone || '').replace(/\D/g, '');
  const nudgeFormattedPhone = formatWhatsAppDisplayPhone(nudgeContact?.phone);
  const nudgeContactDetails = nudgeContact
    ? formatWhatsAppContactDetails({
        firstName: nudgeContact.firstName,
        lastName: nudgeContact.lastName,
        companyName: nudgeCompany?.name || nudgeQuote?.companyName || nudgeContact.companyName,
        jobTitle: nudgeContact.jobTitle,
        email: nudgeContact.email,
        phone: nudgeContact.phone,
      })
    : '';
  const nudgeWhatsAppUrl = buildWhatsAppLaunchUrl({
    phone: nudgeContact?.phone,
    message: nudgeBody,
  });

  const handleDownloadQuotePdf = async (q: Quote) => {
    if (downloadingPdfId) return;
    if (!canExportReports) {
      setExportNotice('Your assigned role does not allow exporting PDFs or printing reports.');
      return;
    }
    const authorized = await actions.authorizeReportExport().catch(() => false);
    if (!authorized) {
      setExportNotice('Your assigned role does not allow exporting PDFs or printing reports.');
      return;
    }
    setExportNotice(null);
    setDownloadingPdfId(q.id);
    try {
      const linkedContact = contacts.find((c) => c.id === q.contactId);
      const linkedCompany = companies.find((c) => c.id === q.companyId);
      const { downloadQuoteOrInvoicePdf } = await import('../lib/pdfExport');
      await downloadQuoteOrInvoicePdf({
        quote: q,
        workspaceName,
        baseCurrency: currency,
        contact: linkedContact,
        company: linkedCompany,
      });
    } finally {
      setDownloadingPdfId(null);
    }
  };

  return (
    <div className="space-y-6">
      <SectionHeader
        flushTop
        icon={FileText}
        title="Quotes & Invoices"
        subtitle="Create proposals, send invoices, track overdue balances, and collect payment updates"
      />
      {exportNotice && (
        <div
          role="alert"
          className="px-4 py-2.5 bg-red-50 dark:bg-red-950/50 border border-red-200 dark:border-red-800 rounded-lg text-xs text-red-800 dark:text-red-200 flex items-center justify-between gap-2 print:hidden"
        >
          <span>{exportNotice}</span>
          <button
            type="button"
            onClick={() => setExportNotice(null)}
            className="underline font-medium cursor-pointer shrink-0"
          >
            Dismiss
          </button>
        </div>
      )}
      {/* KPI Strip */}
      <section className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-3 sm:gap-4">
        <div className="bg-light-surface-container-lowest dark:bg-dark-surface-container-lowest border border-light-outline-variant dark:border-dark-outline-variant rounded-md p-4 sm:p-5 min-w-0">
          <span className="text-xs font-medium text-light-on-surface-variant dark:text-dark-on-surface-variant font-label">Active Proposals &amp; Quotes</span>
          <p className="mt-1.5 text-2xl font-bold text-light-on-surface dark:text-dark-on-surface font-mono tabular-nums truncate">
            {formatCurrency(metrics.quotesTotal, currency)}
          </p>
          <p className="mt-1 text-xs text-light-on-surface-variant dark:text-dark-on-surface-variant tabular-nums font-body">
            {metrics.quotesCount} open quotes awaiting approval
          </p>
        </div>

        <div className="bg-light-surface-container-lowest dark:bg-dark-surface-container-lowest border border-light-outline-variant dark:border-dark-outline-variant rounded-md p-4 sm:p-5 min-w-0">
          <span className="text-xs font-medium text-light-on-surface-variant dark:text-dark-on-surface-variant font-label">Outstanding Invoices</span>
          <p className="mt-1.5 text-2xl font-bold text-light-primary dark:text-dark-primary font-mono tabular-nums truncate">
            {formatCurrency(metrics.outstandingTotal, currency)}
          </p>
          <p className="mt-1 text-xs text-light-on-surface-variant dark:text-dark-on-surface-variant tabular-nums font-body">
            {metrics.outstandingCount} sent or awaiting payment
          </p>
        </div>

        <div className="bg-light-surface-container-lowest dark:bg-dark-surface-container-lowest border border-light-outline-variant dark:border-dark-outline-variant rounded-md p-4 sm:p-5 min-w-0">
          <span className="text-xs font-medium text-light-on-surface-variant dark:text-dark-on-surface-variant font-label">Collected Paid Revenue</span>
          <p className="mt-1.5 text-2xl font-bold text-emerald font-mono tabular-nums truncate">
            {formatCurrency(metrics.paidTotal, currency)}
          </p>
          <p className="mt-1 text-xs text-light-on-surface-variant dark:text-dark-on-surface-variant tabular-nums font-body">
            {metrics.paidCount} settled invoices
          </p>
        </div>

        <div className="bg-light-surface-container-lowest dark:bg-dark-surface-container-lowest border border-light-outline-variant dark:border-dark-outline-variant rounded-md p-4 sm:p-5 min-w-0">
          <span className="text-xs font-medium text-light-on-surface-variant dark:text-dark-on-surface-variant font-label">Overdue Balance</span>
          <p
            className={`mt-1.5 text-2xl font-bold font-mono tabular-nums truncate ${
              metrics.overdueCount > 0 ? 'text-light-on-error-container dark:text-dark-on-error-container' : 'text-light-on-surface dark:text-dark-on-surface'
            }`}
          >
            {formatCurrency(metrics.overdueTotal, currency)}
          </p>
          <p className="mt-1 text-xs text-light-on-surface-variant dark:text-dark-on-surface-variant tabular-nums font-body">
            {metrics.overdueCount} overdue {metrics.overdueCount === 1 ? 'document' : 'documents'}
          </p>
        </div>
      </section>

      {/* Toolbar */}
      <div className="bg-light-surface-container-lowest dark:bg-dark-surface-container-lowest border border-light-outline-variant dark:border-dark-outline-variant rounded-md p-3 sm:p-4 flex flex-col lg:flex-row lg:items-center justify-between gap-4">
        <div className="flex flex-wrap items-center gap-1 p-0.5 sm:p-1 bg-light-surface-container-low dark:bg-dark-surface-container-low border border-light-outline-variant dark:border-dark-outline-variant rounded-md self-start">
          {(['All', 'Quote', 'Invoice', 'Overdue', 'Paid'] as FilterTab[]).map((tab) => (
            <button
              key={tab}
              type="button"
              onClick={() => setFilterTab(tab)}
              className={`px-2.5 py-1 text-xs font-medium rounded-sm transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                filterTab === tab
                  ? 'bg-light-surface-container-lowest dark:bg-dark-surface-container-lowest text-light-on-surface dark:text-dark-on-surface shadow-xs border border-light-outline-variant dark:border-dark-outline-variant'
                  : 'text-light-on-surface-variant dark:text-dark-on-surface-variant hover:text-light-on-surface dark:hover:text-dark-on-surface'
              }`}
            >
              {tab === 'Quote' ? 'Quotes' : tab === 'Invoice' ? 'Invoices' : tab}
            </button>
          ))}
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <div className="relative flex-1 sm:flex-initial min-w-[180px]">
            <Search className="w-4 h-4 text-light-on-surface-variant dark:text-dark-on-surface-variant absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search # or client..."
              className="h-8 sm:h-9 pl-8 pr-3 text-xs sm:text-sm bg-light-surface-container-low dark:bg-dark-surface-container-low border border-light-outline-variant dark:border-dark-outline-variant rounded-md text-light-on-surface dark:text-dark-on-surface placeholder:text-light-on-surface-variant/60 dark:placeholder:text-dark-on-surface-variant/60 focus:outline-none focus:bg-light-surface-container-lowest dark:focus:bg-dark-surface-container-lowest focus:border-blue-500 w-full sm:w-52"
            />
          </div>

          <button
            type="button"
            onClick={() => openCreateModal()}
            className="h-8 sm:h-9 px-3.5 bg-light-primary dark:bg-dark-primary hover:brightness-110 text-light-on-primary dark:text-dark-on-primary text-xs font-medium rounded-md inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer transition-colors"
          >
            <Plus className="w-4 h-4" />
            <span>New Quote / Invoice</span>
          </button>
        </div>
      </div>

      {/* Quotes & Invoices Table */}
      <div className="bg-light-surface-container-lowest dark:bg-[#0F1623] border border-light-outline-variant dark:border-[#1E293B] rounded-lg overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full min-w-[760px] text-left border-collapse">
            <thead>
              <tr className="bg-light-surface-container-low dark:bg-[#0F1623] border-b border-light-outline-variant dark:border-[#1E293B] text-xs font-label text-light-on-surface-variant dark:text-[#94A3B8]">
                <th className="py-2.5 px-4 font-medium">Number</th>
                <th className="py-2.5 px-4 font-medium">Title &amp; Linked Deal</th>
                <th className="py-2.5 px-4 font-medium">Client</th>
                <th className="py-2.5 px-4 font-medium">Type</th>
                <th className="py-2.5 px-4 font-medium">Status</th>
                <th className="py-2.5 px-4 font-medium">Due Date</th>
                <th className="py-2.5 px-4 font-medium text-right">Total</th>
                <th className="py-2.5 px-4 font-medium text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-[#1E293B] text-sm">
              {filteredQuotes.length === 0 ? (
                <tr>
                  <td colSpan={8} className="py-12 text-center text-slate-500 dark:text-[#94A3B8]">
                    No quotes or invoices match your current filter.
                  </td>
                </tr>
              ) : (
                visibleQuotes.map((q) => {
                  const rowCurr = q.currencyCode || currency;
                  const conv = convertToBaseCurrency(
                    q.total,
                    rowCurr,
                    q.exchangeRateSnapshot,
                    currency
                  );
                  return (
                  <tr key={q.id} className="h-10 hover:bg-slate-50/80 dark:hover:bg-[#161F30]/70 transition-colors">
                    <td className="py-2 px-4 font-mono tabular-nums text-xs font-semibold text-slate-900 dark:text-[#F8FAFC] whitespace-nowrap">
                      <div className="flex items-center gap-1.5">
                        <span>{q.number}</span>
                        {q.status === 'Paid' && (
                          <Lock className="w-3 h-3 text-slate-400 dark:text-slate-500" aria-label="Paid and locked" />
                        )}
                      </div>
                    </td>
                    <td className="py-2 px-4">
                      <button
                        type="button"
                        onClick={() => {
                          setPreviewMode('internal');
                          setPreviewQuote(q);
                        }}
                        className="font-medium text-slate-900 dark:text-[#F8FAFC] hover:text-blue-700 dark:hover:text-[#3B82F6] text-left cursor-pointer"
                      >
                        {q.title}
                      </button>
                      {q.dealId && (
                        <button
                          type="button"
                          onClick={() => onSelectRecord({ kind: 'deal', id: q.dealId })}
                          className="block text-xs text-blue-600 dark:text-[#93C5FD] hover:underline cursor-pointer"
                        >
                          Deal: {q.dealTitle}
                        </button>
                      )}
                    </td>
                    <td className="py-2 px-4 text-xs text-slate-600 dark:text-[#94A3B8]">
                      {[q.companyName, q.contactName].filter(Boolean).join(' · ') || '—'}
                    </td>
                    <td className="py-2 px-4 text-xs font-medium text-slate-700 dark:text-[#F8FAFC]">{q.kind}</td>
                    <td className="py-2 px-4 text-xs">
                      <span className={statusTextClass(q.status)}>{q.status}</span>
                    </td>
                    <td className="py-2 px-4 text-xs font-mono tabular-nums text-slate-600 dark:text-[#94A3B8] whitespace-nowrap">
                      {formatShortDate(q.dueDate)}
                    </td>
                    <td className="py-2 px-4 text-right font-mono tabular-nums whitespace-nowrap">
                      <span className="font-semibold text-slate-900 dark:text-[#F8FAFC] block">
                        {formatCurrency(q.total, rowCurr)}
                      </span>
                      {(conv.convertedFromForeign || conv.isLegacyBase) && (
                        <span className="block text-[11px] text-slate-500 dark:text-[#94A3B8] font-normal">
                          ≈ {formatCurrency(conv.baseAmount, conv.snapshotBaseCurrency || currency)}
                          {conv.isLegacyBase ? ` · Legacy (${conv.snapshotBaseCurrency})` : ''}
                        </span>
                      )}
                    </td>
                    <td className="py-2 px-4 text-right whitespace-nowrap">
                      <div className="inline-flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => {
                            setPreviewMode('internal');
                            setPreviewQuote(q);
                          }}
                          className="px-2.5 py-1 text-xs font-medium text-slate-700 dark:text-[#F8FAFC] bg-white dark:bg-[#161F30] border border-slate-200 dark:border-[#1E293B] hover:bg-slate-100 dark:hover:bg-[#1E293B] rounded-md cursor-pointer transition-colors studio-press"
                        >
                          Preview
                        </button>
                        <button
                          type="button"
                          data-testid={`quote-row-download-pdf-${q.id}`}
                          disabled={downloadingPdfId === q.id || !canExportReports}
                          title={!canExportReports ? 'Permission required: Export Reports' : undefined}
                          onClick={() => void handleDownloadQuotePdf(q)}
                          className="px-2.5 py-1 text-xs font-medium text-slate-700 dark:text-[#F8FAFC] bg-white dark:bg-[#161F30] border border-slate-200 dark:border-[#1E293B] hover:bg-slate-100 dark:hover:bg-[#1E293B] rounded-md inline-flex items-center gap-1 cursor-pointer transition-colors studio-press disabled:opacity-50 disabled:cursor-not-allowed"
                        >
                          <Download className="w-3 h-3" />
                          <span>{downloadingPdfId === q.id ? 'PDF...' : 'PDF'}</span>
                        </button>
                        <button
                          type="button"
                          data-testid={`quote-row-share-${q.id}`}
                          onClick={() => setSharingQuote(q)}
                          className="px-2.5 py-1 text-xs font-medium text-blue-700 dark:text-blue-300 bg-blue-50/70 dark:bg-blue-950/40 border border-blue-200 dark:border-blue-900/60 hover:bg-blue-100 dark:hover:bg-blue-900/60 rounded-md inline-flex items-center gap-1 cursor-pointer transition-colors studio-press"
                          title="Share public proposal link with customer"
                        >
                          <Share2 className="w-3 h-3" />
                          <span>{q.publicShare?.status === 'active' ? 'Shared' : 'Share'}</span>
                        </button>
                        {(q.status === 'Sent' || q.status === 'Overdue') && (
                          <button
                            type="button"
                            onClick={() => openNudgeModal(q)}
                            className={`px-2.5 py-1 text-xs font-medium rounded-md inline-flex items-center gap-1 cursor-pointer transition-colors bg-white dark:bg-[#161F30] studio-press ${
                              q.status === 'Overdue'
                                ? 'text-red-700 dark:text-[#FB7185] border border-red-200 dark:border-[#FB7185]/40 hover:bg-red-50 dark:hover:bg-[#4C0519]/50'
                                : 'text-amber-700 dark:text-[#FCD34D] border border-amber-200 dark:border-[#FCD34D]/40 hover:bg-amber-50 dark:hover:bg-[#451A03]/50'
                            }`}
                          >
                            <Bell className="w-3 h-3" />
                            <span>Nudge</span>
                          </button>
                        )}
                        {q.kind === 'Quote' && q.status !== 'Paid' && (
                          <button
                            type="button"
                            onClick={() => actions.convertQuoteToInvoice(q.id)}
                            className="px-2.5 py-1 text-xs font-medium text-blue-700 dark:text-[#93C5FD] bg-white dark:bg-[#161F30] border border-blue-200 dark:border-[#1E293B] hover:bg-blue-50 dark:hover:bg-[#172554] rounded-md cursor-pointer transition-colors studio-press"
                          >
                            Convert Invoice
                          </button>
                        )}
                        {q.status !== 'Paid' && (
                          <button
                            type="button"
                            onClick={() => actions.updateQuoteStatus(q.id, 'Paid')}
                            className="px-2.5 py-1 text-xs font-medium text-emerald-700 dark:text-[#6EE7B7] bg-white dark:bg-[#161F30] border border-emerald-200 dark:border-[#064E3B]/80 hover:bg-emerald-50 dark:hover:bg-[#064E3B]/50 rounded-md cursor-pointer transition-colors studio-press"
                          >
                            Mark Paid
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
        {filteredQuotes.length > visibleCount && (
          <div className="px-4 py-3 bg-slate-50 dark:bg-slate-800/80 border-t border-slate-200 dark:border-slate-800 flex items-center justify-between text-xs text-slate-600 dark:text-slate-300">
            <span className="font-mono tabular-nums">
              Showing {visibleQuotes.length} of {filteredQuotes.length} documents
            </span>
            <button
              type="button"
              onClick={() => setVisibleCount((prev) => prev + 50)}
              className="px-3 py-1.5 bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-700 rounded-md font-medium text-slate-700 dark:text-slate-200 cursor-pointer"
            >
              Show 50 more
            </button>
          </div>
        )}
      </div>

      {/* Line-Item Quote / Invoice Builder Modal */}
      {editorOpen && (
        <AccessibleDialog
          onClose={() => setEditorOpen(false)}
          ariaLabelledBy="quote-editor-modal-title"
          panelClassName="relative z-10 w-full max-w-3xl mx-4 bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-2xl shadow-2xl overflow-hidden flex flex-col max-h-[90vh]"
        >
            <div className="shrink-0 px-5 sm:px-6 py-4 border-b border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 flex items-center justify-between gap-4">
              <h2 id="quote-editor-modal-title" className="text-base font-semibold text-slate-900 dark:text-slate-100 font-display truncate">
                {editingQuote ? `Edit ${editingQuote.number}` : 'Create Quote or Invoice'}
              </h2>
              <button
                type="button"
                onClick={() => setEditorOpen(false)}
                aria-label="Close quote editor"
                className="p-1.5 text-slate-400 hover:text-slate-900 dark:hover:text-white hover:bg-slate-100 dark:hover:bg-slate-800 rounded-lg shrink-0 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={handleSave} className="flex-1 min-h-0 flex flex-col overflow-hidden">
              <div className="flex-1 min-h-0 overflow-y-auto p-5 sm:p-6 space-y-5">
              {/* 1-Line AI Quote Generator */}
              <div className="p-3.5 bg-blue-50/80 dark:bg-blue-950/40 border border-blue-200 dark:border-blue-800/70 rounded-xl space-y-2">
                <div className="flex items-center justify-between gap-2 text-xs font-semibold text-blue-900 dark:text-blue-200">
                  <span className="inline-flex items-center gap-1.5">
                    <Sparkles className="w-3.5 h-3.5 text-blue-600 dark:text-blue-400" />
                    <span>1-Line AI Quote Builder</span>
                  </span>
                  {isDemoMode ? (
                    <button
                      type="button"
                      onClick={() => onRequireAuth?.(`Veylo AI ${kind} Builder`)}
                      className="text-[11px] font-semibold underline text-blue-700 dark:text-blue-300 hover:text-blue-900 dark:hover:text-blue-100 cursor-pointer"
                    >
                      Preview Mode · Sign in for live Veylo AI
                    </button>
                  ) : (
                    <span className="text-[11px] font-mono tabular-nums text-slate-500 dark:text-[#94A3B8]">
                      1 AI credit per draft
                    </span>
                  )}
                </div>
                {aiDisabledByOptIn ? (
                  <div className="p-2.5 bg-amber-50 dark:bg-amber-950/60 border border-amber-200 dark:border-amber-800 rounded-[6px] text-xs text-amber-950 dark:text-amber-200 flex flex-wrap items-center justify-between gap-2">
                    <span>AI access is disabled for your account by your Company Admin.</span>
                  </div>
                ) : (
                  <div className="space-y-2.5">
                    <div className="flex flex-col sm:flex-row gap-2">
                      <input
                        type="text"
                        value={aiPrompt}
                        onChange={(e) => setAiPrompt(e.target.value)}
                        placeholder={
                          kind === 'Invoice'
                            ? 'e.g. Monthly retainer invoice: 20 hrs consulting @ $150, hosting $120, Net 15 terms'
                            : 'e.g. 5-page website redesign + SEO migration + 2-month retainer for $4,500'
                        }
                        className="flex-1 h-9 px-3 text-xs studio-input rounded-[6px]"
                      />
                      <button
                        type="button"
                        data-testid="ai-build-quote-invoice-btn"
                        disabled={aiGenerating || !aiPrompt.trim()}
                        onClick={handleGenerateAiQuote}
                        className="h-9 px-3.5 text-xs font-medium text-white bg-[#2563EB] hover:bg-[#1D4ED8] disabled:opacity-50 rounded-[6px] inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
                      >
                        <Sparkles className="w-3.5 h-3.5" />
                        <span>
                          {aiGenerating
                            ? 'Building…'
                            : isDemoMode
                              ? `Preview ${kind} Items`
                              : `Build ${kind} (1 credit)`}
                        </span>
                      </button>
                    </div>
                    {aiProgress && (
                      <AiProgressPanel
                        status={aiProgress}
                        taskLabel={`AI ${kind} Builder`}
                        compact
                      />
                    )}
                    {aiError && <p className="text-xs text-[#E11D48] dark:text-[#FB7185]">{aiError}</p>}
                  </div>
                )}
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-4 gap-3">
                <div>
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-200 mb-1">Type</label>
                  <select
                    value={kind}
                    onChange={(e) => setKind(e.target.value as QuoteKind)}
                    className="w-full h-9 px-3 text-sm border border-slate-200 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100"
                  >
                    <option value="Quote">Quote / Proposal</option>
                    <option value="Invoice">Invoice</option>
                  </select>
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-200 mb-1">Document #</label>
                  <input
                    type="text"
                    required
                    value={number}
                    onChange={(e) => setNumber(e.target.value)}
                    className="w-full h-9 px-3 text-sm font-mono bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-700 rounded-lg"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-200 mb-1">Status</label>
                  <select
                    value={status}
                    onChange={(e) => setStatus(e.target.value as QuoteStatus)}
                    className="w-full h-9 px-3 text-sm border border-slate-200 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100"
                  >
                    {QUOTE_STATUSES.map((s) => (
                      <option key={s} value={s}>
                        {s}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-200 mb-1">Due Date</label>
                  <input
                    type="date"
                    required
                    value={normalizeDateInputValue(dueDate)}
                    onChange={(e) => setDueDate(e.target.value)}
                    className="w-full h-9 px-3 text-sm font-mono tabular-nums bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-700 rounded-lg"
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-200 mb-1">
                    Document Title *
                  </label>
                  <input
                    type="text"
                    required
                    maxLength={FIELD_LIMITS.title}
                    value={title}
                    onChange={(e) => setTitle(e.target.value)}
                    placeholder="e.g. Brand Refresh & Web Launch Retainer"
                    className="w-full h-9 px-3 text-sm bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-400 border border-slate-200 dark:border-slate-700 rounded-lg"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-200 mb-1">
                    Document Currency
                  </label>
                  <CurrencySelector
                    value={quoteCurrency}
                    baseCurrency={workspaceBase}
                    ariaLabel="Document Currency"
                    onChange={handleQuoteCurrencyChange}
                  />
                </div>
              </div>

              <FxSnapshotField
                recordCurrency={quoteCurrency}
                workspaceBaseCurrency={workspaceBase}
                amount={liveTotal}
                snapshot={fxSnapshot}
                rateSource={fxSource}
                isLoadingRate={loadingFx}
                onRefreshRate={() => void loadRateForQuoteCurrency(quoteCurrency, true)}
                onChangeSnapshot={(nextSnap) => {
                  manualRateEditedRef.current = true;
                  setFxSnapshot(nextSnap);
                  setFxSource('manual');
                }}
              />

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div>
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-200 mb-1">Linked Deal</label>
                  <select
                    value={dealId}
                    onChange={(e) => handleDealChange(e.target.value)}
                    className="w-full h-9 px-3 text-sm border border-slate-200 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100"
                  >
                    <option value="">None</option>
                    {deals.map((d) => (
                      <option key={d.id} value={d.id}>
                        {d.title}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-200 mb-1">Company</label>
                  <select
                    value={companyId}
                    onChange={(e) => setCompanyId(e.target.value)}
                    className="w-full h-9 px-3 text-sm border border-slate-200 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100"
                  >
                    <option value="">None</option>
                    {companies.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.name}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-200 mb-1">Contact</label>
                  <select
                    value={contactId}
                    onChange={(e) => setContactId(e.target.value)}
                    className="w-full h-9 px-3 text-sm border border-slate-200 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100"
                  >
                    <option value="">None</option>
                    {contacts.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.firstName} {c.lastName}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              {/* Saved Service Catalog Strip */}
              <div className="space-y-1.5">
                <span className="text-xs font-medium text-slate-600 dark:text-slate-300 block">
                  Saved Service Catalog ({workspaceBase} base prices — click to insert
                  {quoteCurrency !== workspaceBase ? ` in ${quoteCurrency}` : ''})
                </span>
                <div className="flex flex-wrap items-center gap-1.5">
                  {catalog.map((cat) => (
                    <div
                      key={cat.id}
                      className="inline-flex items-center border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 rounded-md overflow-hidden"
                    >
                      <button
                        type="button"
                        onClick={() => {
                          const convertedUnitPrice =
                            quoteCurrency === workspaceBase
                              ? roundCurrencyAmount(cat.unitPrice, quoteCurrency)
                              : roundCurrencyAmount(
                                  cat.unitPrice / (activeRateToBase || 1),
                                  quoteCurrency
                                );
                          setItems((prev) => [
                            ...prev,
                            {
                              id: generateRecordId('qi'),
                              description: cat.description,
                              quantity: 1,
                              unitPrice: convertedUnitPrice,
                            },
                          ]);
                        }}
                        className="px-2.5 py-1 text-xs text-slate-700 dark:text-slate-200 hover:bg-blue-50 dark:hover:bg-slate-700 hover:text-blue-700 dark:hover:text-blue-300 cursor-pointer"
                      >
                        + {cat.description} ·{' '}
                        <span className="font-mono tabular-nums">
                          {formatCurrency(cat.unitPrice, currency)}
                        </span>
                      </button>
                      {catalog.length > 1 && (
                        <button
                          type="button"
                          aria-label={`Remove ${cat.description} from catalog`}
                          onClick={() => {
                            const next = catalog.filter((item) => item.id !== cat.id);
                            setCatalog(next);
                            void actions.updateServiceCatalog(next);
                          }}
                          className="px-1.5 py-1 text-slate-400 hover:text-red-600 dark:hover:text-rose-400 border-l border-slate-200 dark:border-slate-700 cursor-pointer"
                        >
                          <X className="w-3 h-3" />
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              </div>

              {/* Line Items Editor */}
              <div className="border border-slate-200 dark:border-slate-800 rounded-xl p-4 space-y-3 bg-slate-50/70 dark:bg-slate-800/40">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-semibold text-slate-700 dark:text-slate-200">Line Items</span>
                  <button
                    type="button"
                    onClick={() =>
                      setItems((prev) => [
                        ...prev,
                        {
                          id: generateRecordId('qi'),
                          description: '',
                          quantity: 1,
                          unitPrice: 0,
                        },
                      ])
                    }
                    className="px-2.5 py-1 text-xs font-medium text-blue-700 dark:text-blue-300 bg-white dark:bg-slate-800 border border-slate-200 dark:border-blue-700/70 hover:bg-blue-50 dark:hover:bg-slate-700 rounded-md inline-flex items-center gap-1 cursor-pointer"
                  >
                    <Plus className="w-3.5 h-3.5" />
                    <span>Add Item</span>
                  </button>
                </div>

                <div className="space-y-2">
                  {items.map((item, idx) => (
                    <div key={item.id} className="grid grid-cols-12 gap-2 items-center">
                      <input
                        type="text"
                        required
                        placeholder="Item or service description"
                        value={item.description}
                        onChange={(e) =>
                          setItems((prev) =>
                            prev.map((row, i) =>
                              i === idx ? { ...row, description: e.target.value } : row
                            )
                          )
                        }
                        className="col-span-5 h-8 px-2.5 text-xs bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-400 border border-slate-200 dark:border-slate-700 rounded-md"
                      />
                      <input
                        type="number"
                        min={1}
                        value={item.quantity}
                        onChange={(e) =>
                          setItems((prev) =>
                            prev.map((row, i) =>
                              i === idx
                                ? { ...row, quantity: Math.max(1, Number(e.target.value) || 1) }
                                : row
                            )
                          )
                        }
                        className="col-span-2 h-8 px-2 text-xs font-mono tabular-nums bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-700 rounded-md"
                      />
                      <input
                        type="number"
                        min={0}
                        step={getCurrencyStep(quoteCurrency)}
                        placeholder={getCurrencyPlaceholder(quoteCurrency)}
                        value={item.unitPrice}
                        onChange={(e) =>
                          setItems((prev) =>
                            prev.map((row, i) =>
                              i === idx
                                ? { ...row, unitPrice: Math.max(0, Number(e.target.value) || 0) }
                                : row
                            )
                          )
                        }
                        className="col-span-3 h-8 px-2 text-xs font-mono tabular-nums bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-400 border border-slate-200 dark:border-slate-700 rounded-md"
                      />
                      <button
                        type="button"
                        title="Save line item to reusable catalog"
                        onClick={() => handleSaveItemToCatalog(item)}
                        className="col-span-1 p-1 text-slate-400 hover:text-blue-600 dark:hover:text-blue-400 cursor-pointer flex justify-center"
                      >
                        <BookmarkPlus className="w-3.5 h-3.5" />
                      </button>
                      <button
                        type="button"
                        disabled={items.length <= 1}
                        onClick={() => setItems((prev) => prev.filter((_, i) => i !== idx))}
                        className="col-span-1 p-1 text-slate-400 hover:text-red-600 dark:hover:text-rose-400 disabled:opacity-30 cursor-pointer flex justify-center"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  ))}
                </div>

                <div className="pt-3 border-t border-slate-200 dark:border-slate-700 grid grid-cols-1 sm:grid-cols-3 gap-3 items-end">
                  <div>
                    <label className="block text-xs text-slate-600 dark:text-slate-300 mb-1">Tax Rate (%)</label>
                    <input
                      type="number"
                      min={0}
                      max={100}
                      step="0.1"
                      value={taxRate}
                      onChange={(e) => setTaxRate(e.target.value)}
                      className="w-full h-8 px-2.5 text-xs font-mono tabular-nums bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-700 rounded-md"
                    />
                  </div>
                  <div>
                    <label className="block text-xs text-slate-600 dark:text-slate-300 mb-1">
                      Discount ({quoteCurrency})
                    </label>
                    <input
                      type="number"
                      min={0}
                      step={getCurrencyStep(quoteCurrency)}
                      placeholder={getCurrencyPlaceholder(quoteCurrency)}
                      value={discount}
                      onChange={(e) => setDiscount(e.target.value)}
                      className="w-full h-8 px-2.5 text-xs font-mono tabular-nums bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-400 border border-slate-200 dark:border-slate-700 rounded-md"
                    />
                  </div>
                  <div className="text-right">
                    <span className="block text-xs text-slate-500 dark:text-slate-400">
                      Subtotal {formatCurrency(liveSubtotal, quoteCurrency)}
                    </span>
                    <span className="text-lg font-bold text-slate-900 dark:text-slate-100 font-mono tabular-nums">
                      Total {formatCurrency(liveTotal, quoteCurrency)}
                    </span>
                  </div>
                </div>
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-200 mb-1">Terms &amp; Notes</label>
                <textarea
                  rows={2}
                  value={notes}
                  onChange={(e) => setNotes(e.target.value)}
                  className="w-full p-2.5 text-xs bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-700 rounded-lg"
                />
              </div>

              {byosConnectionState && (
                editingQuote ? (
                  <RecordAttachmentsPanel
                    entityType={editingQuote.kind === 'Invoice' ? 'invoice' : 'quote'}
                    entityId={editingQuote.id}
                    entityName={`${editingQuote.number} · ${editingQuote.title}`}
                    fileLinks={fileLinks}
                    actions={actions}
                    byosConnectionState={byosConnectionState}
                    attachmentOrphans={attachmentOrphans}
                    currentUid={currentUid}
                    isCompanyAdmin={isCompanyAdmin}
                    compact
                    isDemoMode={isDemoMode}
                    onNavigateSettings={onNavigateSettings}
                    onRequireAuth={onRequireAuth}
                  />
                ) : (
                  <p className="text-[11px] text-slate-500 dark:text-slate-400">
                    Save this {kind.toLowerCase()} to attach supporting contracts or files.
                  </p>
                )
              )}
              </div>

              <div className="shrink-0 px-5 sm:px-6 py-4 border-t border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-800/80 flex items-center justify-between gap-3">
                <span className="text-xs font-mono tabular-nums font-semibold text-slate-700 dark:text-slate-200">
                  Total: {formatCurrency(liveTotal, quoteCurrency)}
                </span>
                <div className="flex items-center gap-2.5">
                  <button
                    type="button"
                    disabled={saving}
                    onClick={() => setEditorOpen(false)}
                    className="h-9 px-4 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-700 disabled:opacity-50 disabled:cursor-not-allowed rounded-lg cursor-pointer"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    disabled={saving}
                    className="h-9 px-4 text-xs font-semibold text-white bg-blue-600 hover:bg-blue-700 disabled:opacity-60 disabled:cursor-not-allowed rounded-lg inline-flex items-center gap-1.5 cursor-pointer"
                  >
                    {saving && <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />}
                    <span>{saving ? 'Saving...' : editingQuote ? 'Save Changes' : `Create ${kind}`}</span>
                  </button>
                </div>
              </div>
            </form>
        </AccessibleDialog>
      )}

      {/* Printable Proposal / Invoice Preview & Client Sign-Off Modal */}
      {previewQuote && (
        <AccessibleDialog
          onClose={() => setPreviewQuote(null)}
          ariaLabel={`Preview ${previewQuote.number}`}
          panelClassName="relative z-10 w-full max-w-2xl mx-4 bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-2xl shadow-2xl overflow-hidden flex flex-col max-h-[90vh]"
        >
            <div className="shrink-0 px-5 sm:px-6 py-3.5 bg-slate-50 dark:bg-slate-800/80 border-b border-slate-200 dark:border-slate-800 flex flex-wrap items-center justify-between gap-2 print:hidden">
              <div className="flex items-center gap-2">
                <FileText className="w-4 h-4 text-slate-600 dark:text-slate-300" />
                <div className="flex items-center gap-1 p-0.5 bg-slate-200/80 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-md">
                  <button
                    type="button"
                    onClick={() => setPreviewMode('internal')}
                    className={`px-2 py-0.5 text-xs font-medium rounded cursor-pointer ${
                      previewMode === 'internal'
                        ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 shadow-xs'
                        : 'text-slate-600 dark:text-slate-400'
                    }`}
                  >
                    Internal View
                  </button>
                  <button
                    type="button"
                    onClick={() => setPreviewMode('client')}
                    className={`px-2 py-0.5 text-xs font-medium rounded cursor-pointer ${
                      previewMode === 'client'
                        ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 shadow-xs'
                        : 'text-slate-600 dark:text-slate-400'
                    }`}
                  >
                    Client Sign-Off
                  </button>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                {previewMode === 'internal' && (
                  <>
                    {previewQuote.status !== 'Paid' && (
                      <button
                        type="button"
                        onClick={() => {
                          const q = previewQuote;
                          setPreviewQuote(null);
                          openEditModal(q);
                        }}
                        className="px-2.5 py-1 text-xs font-medium text-slate-700 dark:text-slate-100 bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-600 hover:bg-slate-100 dark:hover:bg-slate-700 rounded-md cursor-pointer"
                      >
                        Edit
                      </button>
                    )}
                    {(previewQuote.status === 'Sent' || previewQuote.status === 'Overdue') && (
                      <button
                        type="button"
                        onClick={() => openNudgeModal(previewQuote)}
                        className="px-2.5 py-1 text-xs font-medium text-amber-800 dark:text-amber-300 bg-white dark:bg-slate-800 border border-amber-200 dark:border-amber-700/70 hover:bg-amber-50 dark:hover:bg-slate-700 rounded-md inline-flex items-center gap-1 cursor-pointer"
                      >
                        <Bell className="w-3.5 h-3.5" />
                        <span>Nudge Payment</span>
                      </button>
                    )}
                    {previewQuote.kind === 'Quote' && previewQuote.status !== 'Paid' && (
                      <button
                        type="button"
                        onClick={async () => {
                          await actions.convertQuoteToInvoice(previewQuote.id);
                          setPreviewQuote(null);
                        }}
                        className="px-2.5 py-1 text-xs font-medium text-blue-700 dark:text-blue-300 bg-white dark:bg-slate-800 border border-blue-200 dark:border-blue-700/70 hover:bg-blue-50 dark:hover:bg-slate-700 rounded-md cursor-pointer"
                      >
                        Convert to Invoice
                      </button>
                    )}
                    {previewQuote.status !== 'Paid' && (
                      <button
                        type="button"
                        onClick={async () => {
                          await actions.updateQuoteStatus(previewQuote.id, 'Paid');
                          setPreviewQuote(null);
                        }}
                        className="px-2.5 py-1 text-xs font-medium text-white bg-emerald-600 hover:bg-emerald-700 rounded-md inline-flex items-center gap-1 cursor-pointer"
                      >
                        <CheckCircle2 className="w-3.5 h-3.5" />
                        <span>Mark Paid</span>
                      </button>
                    )}
                  </>
                )}
                <button
                  type="button"
                  data-testid="quote-preview-download-pdf"
                  disabled={downloadingPdfId === previewQuote.id || !canExportReports}
                  title={!canExportReports ? 'Permission required: Export Reports' : undefined}
                  onClick={() => void handleDownloadQuotePdf(previewQuote)}
                  className="px-2.5 py-1 text-xs font-semibold text-white bg-blue-600 hover:bg-blue-700 rounded-md inline-flex items-center gap-1 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  <Download className="w-3.5 h-3.5" />
                  <span>{downloadingPdfId === previewQuote.id ? 'Building PDF...' : 'Download PDF'}</span>
                </button>
                <button
                  type="button"
                  disabled={!canExportReports}
                  title={!canExportReports ? 'Permission required: Export Reports' : undefined}
                  onClick={async () => {
                    if (!canExportReports) return;
                    const ok = await actions.authorizeReportExport().catch(() => false);
                    if (ok && typeof window !== 'undefined' && typeof window.print === 'function') {
                      window.print();
                    }
                  }}
                  className="px-2.5 py-1 text-xs font-medium text-slate-700 dark:text-slate-100 bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-600 hover:bg-slate-100 dark:hover:bg-slate-700 rounded-md inline-flex items-center gap-1 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  <Printer className="w-3.5 h-3.5" />
                  <span>Print</span>
                </button>
                <button
                  type="button"
                  onClick={() => setPreviewQuote(null)}
                  className="p-1 text-slate-400 hover:text-slate-700 dark:hover:text-white cursor-pointer"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            </div>

            <div className="flex-1 min-h-0 overflow-y-auto p-5 sm:p-8 space-y-6">
              <div className="flex items-start justify-between gap-4 border-b border-slate-200 dark:border-slate-800 pb-5">
                <div>
                  <p className="text-xs font-semibold text-blue-700 dark:text-blue-400 uppercase tracking-wider">
                    {previewQuote.kind}
                  </p>
                  <h3 className="mt-1 text-xl font-bold text-slate-900 dark:text-slate-100 font-display">
                    {workspaceName}
                  </h3>
                  <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">{previewQuote.title}</p>
                </div>
                <div className="text-right text-xs space-y-1">
                  <p className="font-mono font-bold text-sm text-slate-900 dark:text-slate-100">{previewQuote.number}</p>
                  <p className="text-slate-500 dark:text-slate-400 font-mono tabular-nums">
                    Issued: {formatShortDate(previewQuote.issueDate)}
                  </p>
                  <p className="text-slate-500 dark:text-slate-400 font-mono tabular-nums">
                    Due: {formatShortDate(previewQuote.dueDate)}
                  </p>
                  <p className={statusTextClass(previewQuote.status)}>{previewQuote.status}</p>
                </div>
              </div>

              <div className="grid grid-cols-2 gap-4 text-xs">
                <div>
                  <span className="text-slate-500 dark:text-slate-400 block">Prepared For</span>
                  <span className="font-semibold text-slate-900 dark:text-slate-100 text-sm">
                    {previewQuote.companyName || previewQuote.contactName || 'Client Account'}
                  </span>
                  {previewQuote.contactName && previewQuote.companyName && (
                    <span className="block text-slate-600 dark:text-slate-300 mt-0.5">{previewQuote.contactName}</span>
                  )}
                </div>
                {previewQuote.dealTitle && previewMode === 'internal' && (
                  <div className="text-right">
                    <span className="text-slate-500 dark:text-slate-400 block">Linked Opportunity</span>
                    <span className="font-medium text-slate-800 dark:text-slate-200">{previewQuote.dealTitle}</span>
                  </div>
                )}
              </div>

              <div className="overflow-x-auto">
                <table className="w-full min-w-[480px] text-left border-collapse text-xs">
                  <thead>
                    <tr className="border-y border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-800/80 text-slate-500 dark:text-slate-300">
                      <th className="py-2 px-3">Description</th>
                      <th className="py-2 px-3 text-right">Qty</th>
                      <th className="py-2 px-3 text-right">Unit Price</th>
                      <th className="py-2 px-3 text-right">Amount</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                    {previewQuote.items.map((item) => {
                      const pCurr = previewQuote.currencyCode || currency;
                      return (
                        <tr key={item.id}>
                          <td className="py-2.5 px-3 font-medium text-slate-900 dark:text-slate-100">{item.description}</td>
                          <td className="py-2.5 px-3 text-right font-mono tabular-nums text-slate-600 dark:text-slate-300">
                            {item.quantity}
                          </td>
                          <td className="py-2.5 px-3 text-right font-mono tabular-nums text-slate-600 dark:text-slate-300">
                            {formatCurrency(item.unitPrice, pCurr)}
                          </td>
                          <td className="py-2.5 px-3 text-right font-mono tabular-nums font-semibold text-slate-900 dark:text-slate-100">
                            {formatCurrency(item.quantity * item.unitPrice, pCurr)}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>

              {(() => {
                const pCurr = previewQuote.currencyCode || currency;
                const pConv = convertToBaseCurrency(
                  previewQuote.total,
                  pCurr,
                  previewQuote.exchangeRateSnapshot,
                  currency
                );
                return (
                  <div className="flex justify-end">
                    <div className="w-72 space-y-1.5 text-xs">
                      {previewQuote.discount > 0 && (
                        <div className="flex justify-between text-slate-600 dark:text-slate-300">
                          <span>Discount</span>
                          <span className="font-mono tabular-nums">
                            -{formatCurrency(previewQuote.discount, pCurr)}
                          </span>
                        </div>
                      )}
                      <div className="flex justify-between text-slate-600 dark:text-slate-300">
                        <span>Tax ({previewQuote.taxRate}%)</span>
                        <span className="font-mono tabular-nums">Included in total</span>
                      </div>
                      <div className="pt-2 border-t border-slate-200 dark:border-slate-800 flex justify-between items-baseline">
                        <span className="font-semibold text-slate-900 dark:text-slate-100 text-sm">
                          Total Due ({pCurr})
                        </span>
                        <span className="font-bold text-lg text-slate-900 dark:text-slate-100 font-mono tabular-nums">
                          {formatCurrency(previewQuote.total, pCurr)}
                        </span>
                      </div>
                      {(pConv.convertedFromForeign || pConv.isLegacyBase) && (
                        <div className="text-right text-[11px] text-slate-500 dark:text-slate-400 font-mono tabular-nums">
                          Frozen FX: ≈ {formatCurrency(pConv.baseAmount, pConv.snapshotBaseCurrency || currency)}{' '}
                          (1 {pCurr} = {pConv.rateUsed} {pConv.snapshotBaseCurrency || currency})
                          {pConv.isLegacyBase ? ' · Legacy Base' : ''}
                        </div>
                      )}
                    </div>
                  </div>
                );
              })()}

              {previewQuote.notes && (
                <div className="p-3.5 bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700 rounded-lg text-xs text-slate-600 dark:text-slate-300">
                  <span className="font-semibold text-slate-800 dark:text-slate-100 block mb-0.5">Terms &amp; Notes</span>
                  {previewQuote.notes}
                </div>
              )}

              {/* Client Sign-Off Acceptance Box */}
              {previewMode === 'client' && (
                <div className="p-4 border border-slate-200 dark:border-slate-700 rounded-xl bg-slate-50 dark:bg-slate-800/60 space-y-3 print:hidden">
                  {previewQuote.status === 'Accepted' || previewQuote.status === 'Paid' ? (
                    <div className="flex items-center justify-between gap-3">
                      <div className="flex items-center gap-2 text-xs text-emerald-800 dark:text-emerald-300 font-semibold">
                        <CheckCircle2 className="w-4 h-4 text-emerald-600 dark:text-emerald-400" />
                        <span>
                          {previewQuote.status === 'Paid'
                            ? 'Proposal settled & paid.'
                            : 'Proposal approved & accepted by client.'}
                        </span>
                      </div>
                      {previewQuote.kind === 'Quote' && previewQuote.status === 'Accepted' && (
                        <button
                          type="button"
                          onClick={async () => {
                            await actions.convertQuoteToInvoice(previewQuote.id);
                            setPreviewQuote(null);
                          }}
                          className="px-3 py-1.5 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 rounded-lg cursor-pointer"
                        >
                          Convert to Invoice Now
                        </button>
                      )}
                    </div>
                  ) : (
                    <>
                      <div>
                        <p className="text-xs font-semibold text-slate-900 dark:text-slate-100">
                          Client Proposal Sign-Off
                        </p>
                        <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                          Hand the screen over or simulate client acceptance to lock scope and log approval on the deal timeline.
                        </p>
                      </div>
                      <div className="flex flex-col sm:flex-row gap-2">
                        <input
                          type="text"
                          value={clientSignedName}
                          onChange={(e) => setClientSignedName(e.target.value)}
                          placeholder={previewQuote.contactName || 'Type full name to sign...'}
                          className="flex-1 h-9 px-3 text-xs bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-400 border border-slate-200 dark:border-slate-700 rounded-lg"
                        />
                        <button
                          type="button"
                          disabled={signingProposal}
                          onClick={() => handleClientApproveProposal(previewQuote)}
                          className="h-9 px-4 text-xs font-medium text-white bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 rounded-lg inline-flex items-center justify-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
                        >
                          <CheckCircle2 className="w-3.5 h-3.5" />
                          <span>
                            {signingProposal ? 'Recording Sign-Off...' : 'Approve & Sign Proposal'}
                          </span>
                        </button>
                      </div>
                    </>
                  )}
                </div>
              )}

              {previewMode === 'internal' && (
                <>
                  {byosConnectionState && (
                    <div className="print:hidden pt-1">
                      <RecordAttachmentsPanel
                        entityType={previewQuote.kind === 'Invoice' ? 'invoice' : 'quote'}
                        entityId={previewQuote.id}
                        entityName={`${previewQuote.number} · ${previewQuote.title}`}
                        fileLinks={fileLinks}
                        actions={actions}
                        byosConnectionState={byosConnectionState}
                        attachmentOrphans={attachmentOrphans}
                        currentUid={currentUid}
                        isCompanyAdmin={isCompanyAdmin}
                        compact
                        isDemoMode={isDemoMode}
                        onNavigateSettings={onNavigateSettings}
                        onRequireAuth={onRequireAuth}
                      />
                    </div>
                  )}
                  <div className="pt-2 flex justify-between items-center print:hidden">
                  <div className="flex items-center gap-2">
                    {previewQuote.status === 'Draft' && (
                      <button
                        type="button"
                        onClick={async () => {
                          await actions.updateQuoteStatus(previewQuote.id, 'Sent');
                          setPreviewQuote({ ...previewQuote, status: 'Sent' });
                        }}
                        className="px-3 py-1.5 text-xs font-medium text-blue-700 dark:text-blue-300 bg-white dark:bg-slate-800 border border-blue-200 dark:border-blue-700/70 hover:bg-blue-50 dark:hover:bg-slate-700 rounded-lg cursor-pointer"
                      >
                        Mark Sent
                      </button>
                    )}
                    {previewQuote.kind === 'Quote' &&
                      previewQuote.status !== 'Accepted' &&
                      previewQuote.status !== 'Paid' && (
                        <button
                          type="button"
                          onClick={async () => {
                            await actions.updateQuoteStatus(previewQuote.id, 'Accepted');
                            setPreviewQuote({ ...previewQuote, status: 'Accepted' });
                          }}
                          className="px-3 py-1.5 text-xs font-medium text-emerald-700 dark:text-emerald-300 bg-white dark:bg-slate-800 border border-emerald-200 dark:border-emerald-700/70 hover:bg-emerald-50 dark:hover:bg-slate-700 rounded-lg cursor-pointer"
                        >
                          Mark Accepted
                        </button>
                      )}
                  </div>
                  <button
                    type="button"
                    onClick={async () => {
                      await actions.deleteQuote(previewQuote.id);
                      setPreviewQuote(null);
                    }}
                    className="px-3 py-1.5 text-xs font-medium text-red-600 dark:text-rose-400 hover:bg-red-50 dark:hover:bg-rose-950/60 rounded-lg cursor-pointer"
                  >
                    Move to Trash
                  </button>
                  </div>
                </>
              )}
            </div>

            <div className="shrink-0 px-5 sm:px-6 py-3.5 border-t border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-800/80 flex items-center justify-between gap-3 print:hidden">
              <span className="text-xs text-slate-500 dark:text-slate-400 font-mono tabular-nums">
                {previewQuote.number} ·{' '}
                {formatCurrency(previewQuote.total, previewQuote.currencyCode || currency)}
              </span>
              <button
                type="button"
                onClick={() => setPreviewQuote(null)}
                className="h-9 px-4 text-xs font-semibold text-white bg-slate-900 dark:bg-blue-600 hover:bg-slate-800 dark:hover:bg-blue-700 rounded-lg cursor-pointer"
              >
                Close Preview
              </button>
            </div>
        </AccessibleDialog>
      )}

      {/* Overdue / Payment Nudge Modal */}
      {nudgeQuote && (
        <AccessibleDialog
          onClose={() => setNudgeQuote(null)}
          ariaLabelledBy="payment-nudge-modal-title"
          panelClassName="relative z-10 w-full max-w-lg mx-4 bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-2xl shadow-2xl overflow-hidden flex flex-col max-h-[90vh]"
        >
            <div className="shrink-0 px-5 sm:px-6 py-4 border-b border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 flex items-center justify-between gap-4">
              <div className="flex items-center gap-2 min-w-0">
                <Bell className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0" />
                <h3 id="payment-nudge-modal-title" className="text-base font-semibold text-slate-900 dark:text-slate-100 font-display truncate">
                  Payment Nudge · {nudgeQuote.number}
                </h3>
              </div>
              <button
                type="button"
                onClick={() => setNudgeQuote(null)}
                aria-label="Close payment nudge"
                className="p-1.5 text-slate-400 hover:text-slate-900 dark:hover:text-white hover:bg-slate-100 dark:hover:bg-slate-800 rounded-lg shrink-0 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="flex-1 min-h-0 overflow-y-auto p-5 sm:p-6 space-y-4">
              <div className="flex items-center justify-between text-xs text-slate-600 dark:text-slate-300">
                <span>
                  Client: <strong className="text-slate-900 dark:text-slate-100">{nudgeQuote.companyName || nudgeQuote.contactName || 'Client'}</strong>
                </span>
                <span className="font-mono tabular-nums font-semibold text-slate-900 dark:text-slate-100">
                  {formatCurrency(nudgeQuote.total, nudgeQuote.currencyCode || currency)}
                </span>
              </div>

              <div className="flex items-center gap-1 p-1 bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg w-fit">
                {(['Email', 'WhatsApp', 'SMS'] as NudgeChannel[]).map((ch) => (
                  <button
                    key={ch}
                    type="button"
                    onClick={() => {
                      setNudgeChannel(ch);
                      buildNudgeMessage(nudgeQuote, ch);
                    }}
                    className={`px-3 py-1.5 text-xs font-medium rounded-md cursor-pointer ${
                      nudgeChannel === ch
                        ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 shadow-xs'
                        : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
                    }`}
                  >
                    {ch}
                  </button>
                ))}
              </div>

              {nudgeChannel === 'Email' && (
                <div className="space-y-3">
                  {usableEmailSenders.length > 0 && (
                    <div className="space-y-2">
                      <div>
                        <label
                          htmlFor="quotes-nudge-sender-select"
                          className="block text-xs font-medium text-slate-700 dark:text-slate-200 mb-1"
                        >
                          Sender Account
                        </label>
                        <select
                          id="quotes-nudge-sender-select"
                          data-testid="quotes-nudge-sender-select"
                          value={selectedNudgeSenderId}
                          onChange={(e) => setSelectedNudgeSenderId(e.target.value)}
                          className="w-full h-9 px-3 text-xs bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-700 rounded-lg"
                        >
                          {usableEmailSenders.map((s) => (
                            <option key={s.id} value={s.id}>
                              {s.label} · {s.email}
                              {s.isDefault ? ' (Default)' : ''}
                            </option>
                          ))}
                        </select>
                      </div>
                      <label className="inline-flex items-center gap-2 text-xs text-slate-700 dark:text-slate-200 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={nudgeAttachPdf}
                          onChange={(e) => setNudgeAttachPdf(e.target.checked)}
                          className="rounded border-slate-300 dark:border-slate-600"
                        />
                        <span>Attach {nudgeQuote.kind} PDF ({nudgeQuote.number}.pdf)</span>
                      </label>
                    </div>
                  )}
                  <div>
                    <label className="block text-xs font-medium text-slate-700 dark:text-slate-200 mb-1">Subject</label>
                    <input
                      type="text"
                      value={nudgeSubject}
                      onChange={(e) => setNudgeSubject(e.target.value)}
                      className="w-full h-9 px-3 text-xs bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-700 rounded-lg"
                    />
                  </div>
                </div>
              )}

              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-200 mb-1">Message</label>
                <textarea
                  rows={5}
                  value={nudgeBody}
                  onChange={(e) => setNudgeBody(e.target.value)}
                  className="w-full p-3 text-xs bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-700 rounded-lg focus:outline-none focus:border-blue-600 dark:focus:border-blue-500"
                />
              </div>

              {nudgeConfirmEmailSend && nudgeContact?.email && (
                <div className="p-3 bg-blue-50 dark:bg-blue-950/50 border border-blue-200 dark:border-blue-800 rounded-lg space-y-2 text-xs">
                  <p className="font-medium text-blue-950 dark:text-blue-200">
                    Confirm sending payment reminder to{' '}
                    <span className="font-mono">{nudgeContact.email}</span>?
                  </p>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      disabled={nudgeSendingEmail}
                      onClick={() => void handleConfirmedNudgeEmailSend()}
                      className="px-3 py-1.5 bg-blue-600 hover:bg-blue-700 text-white font-medium rounded-md disabled:opacity-50 cursor-pointer"
                    >
                      {nudgeSendingEmail ? 'Sending...' : 'Confirm & Send Email'}
                    </button>
                    <button
                      type="button"
                      onClick={() => setNudgeConfirmEmailSend(false)}
                      className="px-3 py-1.5 text-slate-700 dark:text-slate-200 hover:bg-blue-100 dark:hover:bg-slate-800 rounded-md cursor-pointer"
                    >
                      Cancel
                    </button>
                  </div>
                </div>
              )}

              {nudgeEmailFeedback && (
                <div className="p-2.5 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg text-xs text-slate-700 dark:text-slate-200">
                  {nudgeEmailFeedback}
                </div>
              )}
            </div>

            <div className="shrink-0 px-5 sm:px-6 py-3.5 border-t border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-800/80 space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={async () => {
                      await navigator.clipboard?.writeText(nudgeBody);
                      setNudgeCopied('message');
                      setTimeout(() => setNudgeCopied(null), 1500);
                    }}
                    className="h-9 px-3 text-xs font-medium text-slate-700 dark:text-slate-100 bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-600 hover:bg-slate-100 dark:hover:bg-slate-700 rounded-lg inline-flex items-center gap-1.5 cursor-pointer"
                  >
                    {nudgeCopied === 'message' ? (
                      <Check className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
                    ) : (
                      <Copy className="w-3.5 h-3.5" />
                    )}
                    <span>{nudgeCopied === 'message' ? 'Copied Message' : 'Copy Message'}</span>
                  </button>

                  {nudgeChannel === 'WhatsApp' && nudgeFormattedPhone && (
                    <button
                      type="button"
                      onClick={async () => {
                        await navigator.clipboard?.writeText(nudgeFormattedPhone);
                        setNudgeCopied('phone');
                        setTimeout(() => setNudgeCopied(null), 1500);
                      }}
                      className="h-9 px-3 text-xs font-medium text-slate-700 dark:text-slate-100 bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-600 hover:bg-slate-100 dark:hover:bg-slate-700 rounded-lg inline-flex items-center gap-1.5 cursor-pointer"
                    >
                      {nudgeCopied === 'phone' ? (
                        <Check className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
                      ) : (
                        <Copy className="w-3.5 h-3.5" />
                      )}
                      <span>{nudgeCopied === 'phone' ? 'Copied Phone' : `Copy Phone (${nudgeFormattedPhone})`}</span>
                    </button>
                  )}

                  {nudgeChannel === 'WhatsApp' && nudgeContactDetails && (
                    <button
                      type="button"
                      onClick={async () => {
                        await navigator.clipboard?.writeText(nudgeContactDetails);
                        setNudgeCopied('details');
                        setTimeout(() => setNudgeCopied(null), 1500);
                      }}
                      className="h-9 px-3 text-xs font-medium text-slate-700 dark:text-slate-100 bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-600 hover:bg-slate-100 dark:hover:bg-slate-700 rounded-lg inline-flex items-center gap-1.5 cursor-pointer"
                    >
                      {nudgeCopied === 'details' ? (
                        <Check className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
                      ) : (
                        <Copy className="w-3.5 h-3.5" />
                      )}
                      <span>{nudgeCopied === 'details' ? 'Copied Contact' : 'Copy Contact Details'}</span>
                    </button>
                  )}

                  {nudgeChannel === 'Email' && nudgeContact?.email && (
                    <>
                      <a
                        href={
                          isDemoMode
                            ? '#demo-locked'
                            : `mailto:${encodeURIComponent(nudgeContact.email)}?subject=${encodeURIComponent(nudgeSubject)}&body=${encodeURIComponent(nudgeBody)}`
                        }
                        onClick={(e) => {
                          if (isDemoMode) {
                            e.preventDefault();
                            onRequireAuth?.('Live Email & WhatsApp Outreach');
                          }
                        }}
                        className="h-9 px-3 text-xs font-medium text-blue-700 dark:text-blue-300 bg-white dark:bg-slate-800 border border-blue-200 dark:border-blue-700/70 hover:bg-blue-50 dark:hover:bg-slate-700 rounded-lg inline-flex items-center gap-1.5"
                      >
                        <Mail className="w-3.5 h-3.5" />
                        <span>Mail App</span>
                      </a>
                      <button
                        type="button"
                        onClick={() => {
                          if (isDemoMode) {
                            onRequireAuth?.('Live Email & WhatsApp Outreach');
                            return;
                          }
                          setNudgeConfirmEmailSend(true);
                        }}
                        className="h-9 px-3 text-xs font-medium text-slate-800 dark:text-slate-100 bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-600 hover:bg-slate-100 dark:hover:bg-slate-700 rounded-lg inline-flex items-center gap-1.5 cursor-pointer"
                      >
                        <Send className="w-3.5 h-3.5" />
                        <span>
                          {activeNudgeSender
                            ? `Send via ${activeNudgeSender.label}`
                            : `Send via ${activeEmailProvider.toUpperCase()}`}
                        </span>
                      </button>
                    </>
                  )}

                  {nudgeChannel === 'WhatsApp' &&
                    (nudgeWhatsAppUrl ? (
                      <a
                        href={isDemoMode ? '#demo-locked' : nudgeWhatsAppUrl}
                        target={isDemoMode ? undefined : '_blank'}
                        rel="noopener noreferrer"
                        onClick={(e) => {
                          if (isDemoMode) {
                            e.preventDefault();
                            onRequireAuth?.('Live Email & WhatsApp Outreach');
                          }
                        }}
                        className="h-9 px-3 text-xs font-medium text-emerald-700 dark:text-emerald-300 bg-white dark:bg-slate-800 border border-emerald-200 dark:border-emerald-700/70 hover:bg-emerald-50 dark:hover:bg-slate-700 rounded-lg inline-flex items-center gap-1.5"
                      >
                        <MessageSquare className="w-3.5 h-3.5" />
                        <span>Open WhatsApp (Manual)</span>
                      </a>
                    ) : (
                      <span className="text-xs text-slate-500 dark:text-slate-400">
                        No valid phone number on contact — add phone to open WhatsApp
                      </span>
                    ))}

                  {nudgeChannel === 'SMS' && nudgePhoneDigits && (
                    <a
                      href={
                        isDemoMode
                          ? '#demo-locked'
                          : `sms:${nudgePhoneDigits}?body=${encodeURIComponent(nudgeBody)}`
                      }
                      onClick={(e) => {
                        if (isDemoMode) {
                          e.preventDefault();
                          onRequireAuth?.('Live Email & WhatsApp Outreach');
                        }
                      }}
                      className="h-9 px-3 text-xs font-medium text-slate-700 dark:text-slate-100 bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-600 hover:bg-slate-100 dark:hover:bg-slate-700 rounded-lg inline-flex items-center gap-1.5"
                    >
                      <MessageSquare className="w-3.5 h-3.5" />
                      <span>Open SMS</span>
                    </a>
                  )}
                </div>

                <button
                  type="button"
                  disabled={loggingNudge}
                  onClick={handleLogNudgeSent}
                  className="h-9 px-3.5 text-xs font-semibold text-white bg-blue-600 hover:bg-blue-700 disabled:opacity-50 rounded-lg ml-auto cursor-pointer"
                >
                  {loggingNudge ? 'Logging...' : 'Log Nudge Sent'}
                </button>
              </div>
              {nudgeChannel === 'WhatsApp' && nudgeWhatsAppUrl && (
                <p className="text-[11px] text-slate-500 dark:text-slate-400">
                  {WHATSAPP_MANUAL_SEND_NOTICE}
                </p>
              )}
            </div>
        </AccessibleDialog>
      )}
      {previewQuote && typeof document !== 'undefined' && createPortal(
        <div
          data-testid="quote-print-portal"
          className="quote-print-portal hidden print:block bg-white text-slate-900"
        >
          <div className="max-w-3xl mx-auto p-6 space-y-6">
            <div className="flex items-start justify-between gap-4 border-b border-slate-300 pb-5">
              <div>
                <p className="text-xs font-semibold text-blue-700 uppercase tracking-wider">
                  {previewQuote.kind}
                </p>
                <h2 className="mt-1 text-2xl font-bold text-slate-900 font-display">
                  {workspaceName}
                </h2>
                <p className="text-xs text-slate-600 mt-1">{previewQuote.title}</p>
              </div>
              <div className="text-right text-xs space-y-1">
                <p className="font-mono font-bold text-sm text-slate-900">{previewQuote.number}</p>
                <p className="text-slate-600 font-mono tabular-nums">
                  Issued: {formatShortDate(previewQuote.issueDate)}
                </p>
                <p className="text-slate-600 font-mono tabular-nums">
                  Due: {formatShortDate(previewQuote.dueDate)}
                </p>
                <p className="font-semibold text-slate-800">{previewQuote.status}</p>
              </div>
            </div>

            <div className="grid grid-cols-2 gap-4 text-xs">
              <div>
                <span className="text-slate-500 block">Prepared For</span>
                <span className="font-semibold text-slate-900 text-sm">
                  {previewQuote.companyName || previewQuote.contactName || 'Client Account'}
                </span>
                {previewQuote.contactName && previewQuote.companyName && (
                  <span className="block text-slate-700 mt-0.5">{previewQuote.contactName}</span>
                )}
              </div>
              {previewQuote.dealTitle && previewMode === 'internal' && (
                <div className="text-right">
                  <span className="text-slate-500 block">Linked Opportunity</span>
                  <span className="font-medium text-slate-800">{previewQuote.dealTitle}</span>
                </div>
              )}
            </div>

            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="border-y border-slate-300 bg-slate-100 text-slate-700">
                  <th className="py-2 px-3">Description</th>
                  <th className="py-2 px-3 text-right">Qty</th>
                  <th className="py-2 px-3 text-right">Unit Price</th>
                  <th className="py-2 px-3 text-right">Amount</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200">
                {previewQuote.items.map((item) => {
                  const pCurr = previewQuote.currencyCode || currency;
                  return (
                    <tr key={item.id}>
                      <td className="py-2.5 px-3 font-medium text-slate-900">{item.description}</td>
                      <td className="py-2.5 px-3 text-right font-mono tabular-nums text-slate-700">
                        {item.quantity}
                      </td>
                      <td className="py-2.5 px-3 text-right font-mono tabular-nums text-slate-700">
                        {formatCurrency(item.unitPrice, pCurr)}
                      </td>
                      <td className="py-2.5 px-3 text-right font-mono tabular-nums font-semibold text-slate-900">
                        {formatCurrency(item.quantity * item.unitPrice, pCurr)}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>

            {(() => {
              const pCurr = previewQuote.currencyCode || currency;
              const pConv = convertToBaseCurrency(
                previewQuote.total,
                pCurr,
                previewQuote.exchangeRateSnapshot,
                currency
              );
              return (
                <div className="flex justify-end">
                  <div className="w-72 space-y-1.5 text-xs">
                    {previewQuote.discount > 0 && (
                      <div className="flex justify-between text-slate-700">
                        <span>Discount</span>
                        <span className="font-mono tabular-nums">
                          -{formatCurrency(previewQuote.discount, pCurr)}
                        </span>
                      </div>
                    )}
                    <div className="flex justify-between text-slate-700">
                      <span>Tax ({previewQuote.taxRate}%)</span>
                      <span className="font-mono tabular-nums">Included in total</span>
                    </div>
                    <div className="pt-2 border-t border-slate-300 flex justify-between items-baseline">
                      <span className="font-semibold text-slate-900 text-sm">
                        Total Due ({pCurr})
                      </span>
                      <span className="font-bold text-lg text-slate-900 font-mono tabular-nums">
                        {formatCurrency(previewQuote.total, pCurr)}
                      </span>
                    </div>
                    {(pConv.convertedFromForeign || pConv.isLegacyBase) && (
                      <div className="text-right text-[11px] text-slate-600 font-mono tabular-nums">
                        Frozen FX: ≈ {formatCurrency(pConv.baseAmount, pConv.snapshotBaseCurrency || currency)}{' '}
                        (1 {pCurr} = {pConv.rateUsed} {pConv.snapshotBaseCurrency || currency})
                        {pConv.isLegacyBase ? ' · Legacy Base' : ''}
                      </div>
                    )}
                  </div>
                </div>
              );
            })()}

            {previewQuote.notes && (
              <div className="p-3.5 bg-slate-50 border border-slate-300 rounded-lg text-xs text-slate-700">
                <span className="font-semibold text-slate-900 block mb-0.5">Terms &amp; Notes</span>
                {previewQuote.notes}
              </div>
            )}
          </div>
        </div>,
        document.body
      )}

      {sharingQuote && (
        <PublicShareQuoteModal
          quote={sharingQuote}
          workspaceId={workspaceId || ''}
          workspaceName={workspaceName}
          currency={currency}
          actions={actions}
          onClose={() => setSharingQuote(null)}
          isDemoMode={isDemoMode}
          onRequireAuth={onRequireAuth}
        />
      )}
    </div>
  );
};
