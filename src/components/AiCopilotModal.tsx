import React, { useEffect, useRef, useState } from 'react';
import {
  Camera,
  FileText,
  MessageSquare,
  Mic,
  Plus,
  Send,
  Sparkles,
  Square,
  Upload,
  X,
} from 'lucide-react';
import { useAccessibleDialog } from '../hooks/useAccessibleDialog';
import { CrmActions } from '../hooks/useCrmData';
import {
  AiJobError,
  AiJobStatusResponse,
  AiStatusResponse,
  cancelAiJob,
  fetchAiStatus,
  formatAiTaskBalanceText,
  submitAndPollAiJob,
} from '../lib/aiJobClient';
import { ChatTurnMessage, VEYLO_AI_BRAND_NAME } from '../lib/aiModels';
import {
  blobToTypedFile,
  inferAudioExtensionFromMime,
  persistFileToByosBeforeSuccess,
} from '../lib/byosUniversalPersistence';
import { Company, PipelineDefinition, PriorityLevel, WorkspaceMember } from '../types/crm';
import { offsetDaysISO, todayISO } from '../utils/formatters';
import { AiProgressPanel } from './AiProgressPanel';
import { AiTopUpModal } from './AiTopUpModal';
import { SelectedRecord } from './RecordDetailDrawer';

interface AiCopilotModalProps {
  pipelines: PipelineDefinition[];
  companies: Company[];
  actions: CrmActions;
  crmContextSummary?: string;
  aiLocked?: boolean;
  aiEnabled?: boolean;
  isAdmin?: boolean;
  workspaceId?: string;
  currentUid?: string;
  workspaceMembers?: WorkspaceMember[];
  onOpenAiSettings?: () => void;
  isDemoMode?: boolean;
  onRequireAuth?: (featureName: string) => void;
  onClose: () => void;
  onCreated: (record: SelectedRecord) => void;
}

interface ExtractedPayload {
  summary: string;
  contact: {
    firstName: string;
    lastName: string;
    email: string;
    phone: string;
    jobTitle: string;
    notes: string;
  };
  company: {
    name: string;
    domain: string;
    industry: string;
    city: string;
  };
  deal: {
    title: string;
    value: number;
    stage: string;
    priority: string;
    notes: string;
  };
  task: {
    subject: string;
    body: string;
    daysFromToday: number;
  };
}

interface ChatUiMessage extends ChatTurnMessage {
  id: string;
}

type CaptureMode = 'chat' | 'text' | 'voice' | 'photo';

const SAMPLE_NOTES = [
  {
    label: 'Discovery Call Note',
    text: 'Just got off a 20-min call with Maya Lin (VP Operations at Harbor Roasters, harborroasters.com, Seattle). Phone +1 206 555 0144, email maya@harborroasters.com. They want a 6-month B2B wholesale portal & branding retainer around $14,500. High priority — send revised proposal by Thursday.',
  },
  {
    label: 'Inbound Email Thread',
    text: 'Hi team, this is David Kalu from Northstar Dental Group (northstardental.io). We have 3 clinics and need patient intake automation plus SMS reminders starting next month. Budget is roughly $4,800. Best number is +1 312 555 0198.',
  },
];

const STARTER_PROMPTS = [
  'Summarize my open pipeline and top priorities today',
  'Draft a warm follow-up message for a stalled proposal',
  'Give me 3 discovery questions for a new SMB lead',
];

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      const commaIdx = result.indexOf(',');
      resolve(commaIdx >= 0 ? result.slice(commaIdx + 1) : result);
    };
    reader.onerror = () => reject(new Error('Unable to read media file.'));
    reader.readAsDataURL(blob);
  });
}

function formatTimer(seconds: number): string {
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

export const AiCopilotModal: React.FC<AiCopilotModalProps> = ({
  pipelines,
  companies,
  actions,
  crmContextSummary,
  aiEnabled = true,
  isAdmin = false,
  workspaceId = '',
  currentUid = '',
  workspaceMembers = [],
  onOpenAiSettings,
  isDemoMode = false,
  onRequireAuth,
  onClose,
  onCreated,
}) => {
  const [captureMode, setCaptureMode] = useState<CaptureMode>('chat');
  const [aiStatus, setAiStatus] = useState<AiStatusResponse | null>(null);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [showTopUp, setShowTopUp] = useState(false);
  const dialogRef = useRef<HTMLDivElement | null>(null);

  useAccessibleDialog({
    open: true,
    containerRef: dialogRef,
    onClose,
    closeOnEscape: !showTopUp,
  });

  const [chatMessages, setChatMessages] = useState<ChatUiMessage[]>([]);
  const [chatInput, setChatInput] = useState('');
  const [chatLoading, setChatLoading] = useState(false);
  const [includeCrmContext, setIncludeCrmContext] = useState(true);
  const chatEndRef = useRef<HTMLDivElement | null>(null);

  const [activeProgress, setActiveProgress] = useState<AiJobStatusResponse | null>(null);
  const [activeJobLabel, setActiveJobLabel] = useState<string>('');
  const [cancelling, setCancelling] = useState(false);
  const abortRef = useRef<AbortController | null>(null);

  const [rawText, setRawText] = useState('');
  const [extracting, setExtracting] = useState(false);
  const [importing, setImporting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [needsTopUp, setNeedsTopUp] = useState(false);
  const [extracted, setExtracted] = useState<ExtractedPayload | null>(null);
  const [selectedPipelineId, setSelectedPipelineId] = useState(
    pipelines[0]?.id || 'pipe_sales'
  );

  // Voice memo state
  const [recording, setRecording] = useState(false);
  const [recordSeconds, setRecordSeconds] = useState(0);
  const [audioBlob, setAudioBlob] = useState<Blob | null>(null);
  const [audioUrl, setAudioUrl] = useState<string | null>(null);
  const [audioMime, setAudioMime] = useState<string>('audio/webm');
  const [audioLabel, setAudioLabel] = useState<string>('');
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const mediaStreamRef = useRef<MediaStream | null>(null);
  const timerRef = useRef<number | null>(null);
  const audioUrlRef = useRef<string | null>(null);
  const imageUrlRef = useRef<string | null>(null);

  // Photo / Business card state
  const [imageFile, setImageFile] = useState<File | null>(null);
  const [imageUrl, setImageUrl] = useState<string | null>(null);
  const [dragOver, setDragOver] = useState(false);

  audioUrlRef.current = audioUrl;
  imageUrlRef.current = imageUrl;

  const selectedPipeline =
    pipelines.find((p) => p.id === selectedPipelineId) || pipelines[0];
  const stageOptions = selectedPipeline?.stages || [];

  const refreshStatus = async () => {
    if (isDemoMode) return;
    try {
      const s = await fetchAiStatus();
      setAiStatus(s);
      setStatusError(null);
    } catch (err) {
      setStatusError(err instanceof Error ? err.message : 'Unable to check AI balance.');
    }
  };

  useEffect(() => {
    void refreshStatus();
  }, [isDemoMode]);

  useEffect(() => {
    chatEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [chatMessages, chatLoading, activeProgress]);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
      if (timerRef.current) window.clearInterval(timerRef.current);
      if (mediaRecorderRef.current && mediaRecorderRef.current.state !== 'inactive') {
        try {
          mediaRecorderRef.current.stop();
        } catch {
          // ignore
        }
      }
      mediaStreamRef.current?.getTracks().forEach((t) => t.stop());
      if (audioUrlRef.current) URL.revokeObjectURL(audioUrlRef.current);
      if (imageUrlRef.current) URL.revokeObjectURL(imageUrlRef.current);
    };
  }, []);

  const resolvedIsAdmin = aiStatus ? aiStatus.role === 'company_admin' : isAdmin;
  const aiUnavailable = Boolean(!isDemoMode && aiStatus && !aiStatus.available);
  const aiDisabledByOptIn = !isDemoMode && !aiEnabled;
  const busy = chatLoading || extracting;

  const handleCancelActiveJob = async () => {
    if (!activeProgress?.jobId || cancelling) return;
    setCancelling(true);
    try {
      await cancelAiJob(activeProgress.jobId);
      abortRef.current?.abort();
      setActiveProgress(null);
      setChatLoading(false);
      setExtracting(false);
      await refreshStatus();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not cancel request.');
    } finally {
      setCancelling(false);
    }
  };

  const handleSendChat = async (overridePrompt?: string) => {
    const promptText = (overridePrompt ?? chatInput).trim();
    if (!promptText || busy || aiDisabledByOptIn || aiUnavailable) return;

    setError(null);
    setNeedsTopUp(false);

    if (isDemoMode) {
      const userMsg: ChatUiMessage = {
        id: `msg_${Date.now().toString(36)}_u`,
        role: 'user',
        content: promptText,
      };
      const assistantMsg: ChatUiMessage = {
        id: `msg_${Date.now().toString(36)}_a`,
        role: 'assistant',
        content: `Sample ${VEYLO_AI_BRAND_NAME} Preview for "${promptText}":\n\n1. Top Priority: Review open deals in ${crmContextSummary || 'your active pipeline'}.\n2. Next Action: Send a concise value recap and propose a 15-minute review slot.\n\n(Sign in to use your workspace's Veylo AI requests.)`,
      };
      setChatMessages((prev) => [...prev, userMsg, assistantMsg]);
      if (!overridePrompt) setChatInput('');
      return;
    }

    const userMsg: ChatUiMessage = {
      id: `msg_${Date.now().toString(36)}_u`,
      role: 'user',
      content: promptText,
    };
    const nextHistory = [...chatMessages, userMsg];
    setChatMessages(nextHistory);
    if (!overridePrompt) setChatInput('');
    setChatLoading(true);
    setActiveJobLabel('Assistant Reply');

    const controller = new AbortController();
    abortRef.current = controller;

    try {
      const outcome = await submitAndPollAiJob<{ reply?: string }>({
        endpoint: '/api/ai/chat',
        body: {
          crmContext: includeCrmContext ? crmContextSummary : undefined,
          messages: nextHistory.map((m) => ({ role: m.role, content: m.content })),
        },
        signal: controller.signal,
        onProgress: (st) => setActiveProgress(st),
      });

      const assistantMsg: ChatUiMessage = {
        id: `msg_${Date.now().toString(36)}_a`,
        role: 'assistant',
        content: String(outcome.result?.reply || '').trim() || 'No response text returned.',
      };
      setChatMessages((prev) => [...prev, assistantMsg]);
      setActiveProgress(null);
      await refreshStatus();
    } catch (err) {
      // Preserve draft prompt in input on failure so user never loses text
      if (!overridePrompt) {
        setChatInput(promptText);
      }
      setChatMessages((prev) => prev.filter((m) => m.id !== userMsg.id));
      if (err instanceof DOMException && err.name === 'AbortError') return;
      if (err instanceof AiJobError) {
        setError(err.message);
        if (err.status === 402 || err.code === 'INSUFFICIENT_AI_CREDITS') {
          setNeedsTopUp(true);
        }
        if (err.job) setActiveProgress(err.job);
      } else {
        setError(err instanceof Error ? err.message : `Unable to reach ${VEYLO_AI_BRAND_NAME}.`);
      }
      await refreshStatus();
    } finally {
      setChatLoading(false);
    }
  };

  const stopMicTracks = () => {
    if (timerRef.current) {
      window.clearInterval(timerRef.current);
      timerRef.current = null;
    }
    mediaStreamRef.current?.getTracks().forEach((t) => t.stop());
    mediaStreamRef.current = null;
  };

  const handleStartRecording = async () => {
    setError(null);
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
      setError('Live microphone recording is unavailable in this browser. Upload an audio file instead.');
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      mediaStreamRef.current = stream;
      const preferred = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg'];
      const mimeType = preferred.find((t) => MediaRecorder.isTypeSupported(t)) || '';
      const recorder = mimeType
        ? new MediaRecorder(stream, { mimeType })
        : new MediaRecorder(stream);

      const chunks: BlobPart[] = [];
      recorder.ondataavailable = (ev) => {
        if (ev.data && ev.data.size > 0) chunks.push(ev.data);
      };
      recorder.onstop = () => {
        const mime = recorder.mimeType || mimeType || 'audio/webm';
        const blob = new Blob(chunks, { type: mime });
        if (audioUrl) URL.revokeObjectURL(audioUrl);
        setAudioBlob(blob);
        setAudioMime(mime.split(';')[0] || 'audio/webm');
        setAudioUrl(URL.createObjectURL(blob));
        setAudioLabel('Live voice memo');
        stopMicTracks();
        setRecording(false);
      };

      mediaRecorderRef.current = recorder;
      setRecordSeconds(0);
      setRecording(true);
      recorder.start();
      timerRef.current = window.setInterval(() => setRecordSeconds((s) => s + 1), 1000);
    } catch {
      stopMicTracks();
      setRecording(false);
      setError('Microphone permission denied or unavailable. You can still upload an audio file.');
    }
  };

  const handleStopRecording = () => {
    if (mediaRecorderRef.current && mediaRecorderRef.current.state !== 'inactive') {
      mediaRecorderRef.current.stop();
    } else {
      stopMicTracks();
      setRecording(false);
    }
  };

  const handleAudioFileSelected = (file: File | undefined) => {
    if (!file) return;
    setError(null);
    if (file.size > 8 * 1024 * 1024) {
      setError('Audio file is over 8 MB. Please trim it before extracting.');
      return;
    }
    if (audioUrl) URL.revokeObjectURL(audioUrl);
    setAudioBlob(file);
    setAudioMime(file.type || 'audio/mp3');
    setAudioUrl(URL.createObjectURL(file));
    setAudioLabel(file.name);
  };

  const handleImageSelected = (file: File | undefined) => {
    if (!file) return;
    setError(null);
    if (!file.type.startsWith('image/')) {
      setError('Please select a PNG, JPG, or WEBP image file.');
      return;
    }
    if (file.size > 8 * 1024 * 1024) {
      setError('Image is over 8 MB. Please choose a smaller photo or screenshot.');
      return;
    }
    if (imageUrl) URL.revokeObjectURL(imageUrl);
    setImageFile(file);
    setImageUrl(URL.createObjectURL(file));
  };

  const handlePasteImage = (e: React.ClipboardEvent) => {
    const items = e.clipboardData?.items;
    if (!items) return;
    for (let i = 0; i < items.length; i++) {
      if (items[i].type.startsWith('image/')) {
        const file = items[i].getAsFile();
        if (file) {
          e.preventDefault();
          setCaptureMode('photo');
          handleImageSelected(file);
          return;
        }
      }
    }
  };

  const canExtract =
    captureMode === 'text'
      ? Boolean(rawText.trim())
      : captureMode === 'voice'
        ? Boolean(audioBlob || rawText.trim())
        : Boolean(imageFile || rawText.trim());

  const handleExtract = async () => {
    if (!canExtract || busy || aiDisabledByOptIn || aiUnavailable) return;
    setError(null);
    setNeedsTopUp(false);

    if (isDemoMode) {
      setExtracted({
        summary: 'Sample demo extraction — sign in to analyze live notes, voice memos, or photos.',
        contact: {
          firstName: 'Maya',
          lastName: 'Lin',
          email: 'maya@harborroasters.com',
          phone: '+1 206 555 0144',
          jobTitle: 'VP Operations',
          notes: rawText.trim().slice(0, 240) || 'Captured from sample demo.',
        },
        company: {
          name: 'Harbor Roasters',
          domain: 'harborroasters.com',
          industry: 'Food & Beverage',
          city: 'Seattle',
        },
        deal: {
          title: 'Harbor Roasters Wholesale Portal',
          value: 14500,
          stage: stageOptions[0]?.stage || 'Discovery',
          priority: 'High',
          notes: '6-month B2B wholesale portal & branding retainer.',
        },
        task: {
          subject: 'Send revised proposal to Harbor Roasters',
          body: 'Follow up with finalized scope and pricing.',
          daysFromToday: 2,
        },
      });
      return;
    }

    setExtracting(true);
    setActiveJobLabel(
      captureMode === 'voice'
        ? 'Voice Transcription & Capture'
        : captureMode === 'photo'
          ? 'Image CRM Extraction'
          : 'Note Extraction'
    );
    const controller = new AbortController();
    abortRef.current = controller;

    try {
      let mediaBase64 = '';
      let mediaMimeType = '';
      if (captureMode === 'voice' && audioBlob) {
        const safeMime = (audioMime || audioBlob.type || 'audio/webm').split(';')[0].trim().toLowerCase();
        const ext = inferAudioExtensionFromMime(safeMime);
        const audioFile = blobToTypedFile(
          audioBlob,
          `voice-note-${todayISO()}-${Date.now().toString(36)}.${ext}`,
          safeMime
        );
        await persistFileToByosBeforeSuccess({
          file: audioFile,
          sourceCategory: 'audio_recording',
          uploadAttachment: actions.uploadAttachment,
        });
        mediaBase64 = await blobToBase64(audioBlob);
        mediaMimeType = safeMime;
      } else if (captureMode === 'photo' && imageFile) {
        await persistFileToByosBeforeSuccess({
          file: imageFile,
          sourceCategory: 'ai_input',
          uploadAttachment: actions.uploadAttachment,
        });
        mediaBase64 = await blobToBase64(imageFile);
        mediaMimeType = imageFile.type || 'image/jpeg';
      }

      const outcome = await submitAndPollAiJob<ExtractedPayload>({
        endpoint: '/api/ai/extract-crm',
        body: {
          text: rawText.trim(),
          mediaBase64: mediaBase64 || undefined,
          mediaMimeType: mediaMimeType || undefined,
          stages: stageOptions.map((s) => s.stage),
        },
        signal: controller.signal,
        onProgress: (st) => setActiveProgress(st),
      });

      setExtracted(outcome.result);
      setActiveProgress(null);
      if (audioUrlRef.current) URL.revokeObjectURL(audioUrlRef.current);
      if (imageUrlRef.current) URL.revokeObjectURL(imageUrlRef.current);
      setAudioBlob(null);
      setAudioUrl(null);
      setAudioLabel('');
      setImageFile(null);
      setImageUrl(null);
      await refreshStatus();
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') return;
      if (err instanceof AiJobError) {
        setError(err.message);
        if (err.status === 402 || err.code === 'INSUFFICIENT_AI_CREDITS') {
          setNeedsTopUp(true);
        }
        if (err.job) setActiveProgress(err.job);
      } else {
        setError(err instanceof Error ? err.message : 'Unable to extract CRM records.');
      }
      await refreshStatus();
    } finally {
      setExtracting(false);
    }
  };

  const handleCreateRecords = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!extracted) return;
    setImporting(true);
    setError(null);
    try {
      let companyId = '';
      const companyName = extracted.company.name.trim();
      if (companyName) {
        const existing = companies.find(
          (c) => c.name.toLowerCase() === companyName.toLowerCase()
        );
        companyId = existing
          ? existing.id
          : await actions.createCompany({
              name: companyName,
              domain: extracted.company.domain || '',
              industry: extracted.company.industry || 'General',
              size: '1-10',
              annualRevenue: 0,
              phone: extracted.contact.phone || '',
              city: extracted.company.city || '',
              country: '',
              accountType: 'Prospect',
              notes: extracted.summary,
              customValues: {},
            });
      }

      const contactId = await actions.createContact({
        firstName: extracted.contact.firstName || 'New',
        lastName: extracted.contact.lastName || 'Lead',
        email: extracted.contact.email || 'pending@example.com',
        phone: extracted.contact.phone || '',
        jobTitle: extracted.contact.jobTitle || '',
        companyId,
        companyName,
        lifecycleStage: 'SQL',
        leadStatus: 'Connected',
        leadScore: 72,
        source: captureMode === 'photo' ? 'Event' : 'Outbound',
        tags: [
          captureMode === 'voice'
            ? 'Voice Memo'
            : captureMode === 'photo'
              ? 'Card / Screenshot'
              : 'Veylo AI',
        ],
        notes: extracted.contact.notes || extracted.summary,
        lastContactedAt: todayISO(),
        customValues: {},
      });

      const matchedStage =
        stageOptions.find(
          (s) => s.stage.toLowerCase() === extracted.deal.stage.toLowerCase()
        ) || stageOptions[0];
      const priority: PriorityLevel =
        extracted.deal.priority === 'High' || extracted.deal.priority === 'Low'
          ? extracted.deal.priority
          : 'Medium';

      const dealId = await actions.createDeal({
        pipelineId: selectedPipeline?.id || 'pipe_sales',
        title: extracted.deal.title || `${companyName || extracted.contact.firstName} Opportunity`,
        companyId,
        companyName,
        contactId,
        contactName: `${extracted.contact.firstName} ${extracted.contact.lastName}`.trim(),
        value: Math.max(0, Number(extracted.deal.value) || 0),
        stage: matchedStage?.stage || 'Discovery',
        probability: matchedStage?.defaultProbability ?? 25,
        status: 'Open',
        priority,
        expectedCloseDate: offsetDaysISO(21),
        source: captureMode === 'photo' ? 'Event' : 'Outbound',
        lostReason: '',
        notes: extracted.deal.notes || extracted.summary,
        customValues: {},
      });

      if (extracted.task.subject.trim()) {
        await actions.createActivity({
          type: 'Task',
          subject: extracted.task.subject.trim(),
          body: extracted.task.body || extracted.summary,
          status: 'Open',
          priority,
          dueDate: offsetDaysISO(Math.max(0, Math.min(30, Number(extracted.task.daysFromToday) || 1))),
          outcome: '',
          contactId,
          contactName: `${extracted.contact.firstName} ${extracted.contact.lastName}`.trim(),
          companyId,
          companyName,
          dealId,
          dealTitle: extracted.deal.title,
        });
      }

      onCreated({ kind: 'deal', id: dealId });
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to save extracted records.');
    } finally {
      setImporting(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4 overflow-hidden"
      onPaste={handlePasteImage}
    >
      <div className="fixed inset-0 bg-black/70" onClick={onClose} aria-hidden="true" />
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="veylo-ai-modal-title"
        tabIndex={-1}
        data-testid="veylo-ai-modal"
        className="relative z-10 w-full max-w-2xl mx-2 sm:mx-4 bg-white dark:bg-[#0F1623] text-slate-900 dark:text-[#F8FAFC] border border-[#E2E8F0] dark:border-[#1E293B] rounded-[8px] studio-modal studio-animate-in overflow-hidden flex flex-col max-h-[90vh] focus:outline-none"
      >
        {/* Header */}
        <div className="shrink-0 px-5 py-3.5 border-b border-[#E2E8F0] dark:border-[#1E293B] flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <Sparkles className="w-4 h-4 text-[#2563EB] dark:text-[#3B82F6] shrink-0" />
            <h2 id="veylo-ai-modal-title" className="text-base font-semibold font-display tracking-[-0.02em] truncate">
              {VEYLO_AI_BRAND_NAME}
            </h2>
          </div>

          <div className="flex items-center gap-2">
            {!isDemoMode && (
              resolvedIsAdmin ? (
                <button
                  type="button"
                  data-testid="ai-balance-btn"
                  onClick={() => setShowTopUp(true)}
                  className="px-2.5 py-1 text-[11px] font-mono tabular-nums font-medium rounded-[6px] border border-[#E2E8F0] dark:border-[#1E293B] bg-[#F1F5F9] dark:bg-[#161F30] text-slate-800 dark:text-[#93C5FD] hover:border-[#2563EB]/40 cursor-pointer inline-flex items-center gap-1.5"
                >
                  <span>{formatAiTaskBalanceText(aiStatus)}</span>
                  <Plus className="w-3 h-3" />
                </button>
              ) : (
                <span
                  data-testid="ai-balance-btn"
                  className="px-2.5 py-1 text-[11px] font-mono tabular-nums font-medium rounded-[6px] border border-[#E2E8F0] dark:border-[#1E293B] bg-[#F1F5F9] dark:bg-[#161F30] text-slate-800 dark:text-[#93C5FD] inline-flex items-center gap-1.5"
                >
                  <span>{formatAiTaskBalanceText(aiStatus)}</span>
                </span>
              )
            )}
            <button
              type="button"
              onClick={onClose}
              aria-label="Close Veylo AI"
              className="p-1.5 text-slate-400 hover:text-slate-900 dark:hover:text-[#F8FAFC] hover:bg-[#F1F5F9] dark:hover:bg-[#161F30] rounded-[6px] cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {!extracted ? (
          <>
            {/* Mode Switcher */}
            <div className="shrink-0 border-b border-[#E2E8F0] dark:border-[#1E293B]">
              <div
                role="tablist"
                aria-label="Veylo AI tools"
                className="w-full flex items-stretch overflow-x-auto no-scrollbar"
              >
                {(
                  [
                    { id: 'chat', label: 'Assistant', icon: MessageSquare },
                    { id: 'text', label: 'Note Capture', icon: FileText },
                    { id: 'voice', label: 'Voice Memo', icon: Mic },
                    { id: 'photo', label: 'Photo / Card', icon: Camera },
                  ] as const
                ).map((tab) => {
                  const Icon = tab.icon;
                  const active = captureMode === tab.id;
                  return (
                    <button
                      key={tab.id}
                      type="button"
                      role="tab"
                      aria-selected={active}
                      data-testid={`ai-tab-${tab.id}`}
                      onClick={() => {
                        setError(null);
                        setNeedsTopUp(false);
                        setCaptureMode(tab.id);
                      }}
                      className={`min-h-[42px] flex-none sm:flex-1 px-3 py-2 text-xs font-medium inline-flex items-center justify-center text-center gap-1.5 border-b-2 whitespace-nowrap shrink-0 cursor-pointer transition-colors ${
                        active
                          ? 'border-blue-600 dark:border-blue-400 text-blue-700 dark:text-blue-400 bg-blue-50/40 dark:bg-[#161F30]'
                          : 'border-transparent text-[#475569] dark:text-[#94A3B8] hover:text-slate-900 dark:hover:text-[#F8FAFC] hover:bg-slate-50 dark:hover:bg-[#161F30]/60'
                      }`}
                    >
                      <Icon className="w-3.5 h-3.5 shrink-0" />
                      <span>{tab.label}</span>
                    </button>
                  );
                })}
              </div>

              {captureMode === 'chat' && (
                <div className="px-5 py-1.5 border-t border-[#E2E8F0] dark:border-[#1E293B] bg-slate-50/60 dark:bg-[#090D16]/40 flex justify-end">
                  <label className="inline-flex items-center gap-1.5 text-[11px] text-[#475569] dark:text-[#94A3B8] cursor-pointer">
                    <input
                      type="checkbox"
                      checked={includeCrmContext}
                      onChange={(e) => setIncludeCrmContext(e.target.checked)}
                      className="rounded border-slate-300 dark:border-[#1E293B]"
                    />
                    <span>Use workspace summary</span>
                  </label>
                </div>
              )}
            </div>

            {/* Body */}
            <div className="flex-1 min-h-0 overflow-y-auto p-5 space-y-4">
              {isDemoMode && (
                <div className="p-3 rounded-[8px] bg-blue-50/80 dark:bg-[#172554] border border-blue-200 dark:border-[#1E293B] text-xs text-blue-900 dark:text-[#93C5FD] flex flex-wrap items-center justify-between gap-2">
                  <span>
                    <strong className="text-blue-950 dark:text-[#F8FAFC]">Preview Mode:</strong> Try sample prompts or note capture in memory.
                  </span>
                  {onRequireAuth && (
                    <button
                      type="button"
                      onClick={() => onRequireAuth(VEYLO_AI_BRAND_NAME)}
                      className="font-semibold underline cursor-pointer"
                    >
                      Sign in for live Veylo AI
                    </button>
                  )}
                </div>
              )}

              {aiDisabledByOptIn && (
                <div className="p-3 rounded-[8px] bg-amber-50 dark:bg-[#451A03]/50 border border-amber-200 dark:border-[#FCD34D]/30 text-xs text-amber-950 dark:text-[#FCD34D] flex flex-wrap items-center justify-between gap-2">
                  <span>Veylo AI is switched off in your workspace preferences.</span>
                  {onOpenAiSettings && (
                    <button
                      type="button"
                      onClick={() => {
                        onClose();
                        onOpenAiSettings();
                      }}
                      className="font-semibold underline cursor-pointer"
                    >
                      Manage in Settings
                    </button>
                  )}
                </div>
              )}

              {aiUnavailable && (
                <div className="p-3 rounded-[8px] bg-rose-50 dark:bg-[#4C0519]/40 border border-[#E11D48]/30 dark:border-[#FB7185]/30 text-xs text-[#E11D48] dark:text-[#FB7185]">
                  {aiStatus?.globalPaused
                    ? 'Veylo AI is temporarily paused for maintenance. No credit will be deducted.'
                    : !aiStatus?.memberAiAccessEnabled
                      ? 'Veylo AI access is disabled for your account. Contact your Company Admin.'
                      : 'Veylo AI is currently disabled for this workspace.'}
                </div>
              )}

              {statusError && !isDemoMode && (
                <div className="p-2.5 rounded-[6px] border border-amber-200 dark:border-[#FCD34D]/30 bg-amber-50 dark:bg-[#451A03]/40 text-[11px] text-amber-900 dark:text-[#FCD34D]">
                  {statusError}
                </div>
              )}

              {/* Live 6-stage progress timeline */}
              {activeProgress && (
                <AiProgressPanel
                  status={activeProgress}
                  taskLabel={activeJobLabel}
                  onCancel={() => void handleCancelActiveJob()}
                  cancelling={cancelling}
                />
              )}

              {!isDemoMode && aiStatus?.aiRefundHold && (
                <div
                  data-testid="ai-refund-hold-banner"
                  className="p-3 rounded-[8px] border border-[#E11D48]/30 dark:border-[#FB7185]/30 bg-rose-50 dark:bg-[#4C0519]/40 text-xs text-[#E11D48] dark:text-[#FB7185]"
                >
                  AI usage on your wallet is temporarily paused due to a refund or payment dispute shortfall ({aiStatus.shortfallCredits || 0} credits).
                </div>
              )}

              {!isDemoMode && !resolvedIsAdmin && aiStatus && aiStatus.availableRequests === 0 && !aiStatus.aiRefundHold && (
                <div
                  data-testid="staff-zero-credits-banner"
                  className="p-3 rounded-[8px] border border-amber-200 dark:border-[#FCD34D]/30 bg-amber-50 dark:bg-[#451A03]/40 text-xs text-amber-950 dark:text-[#FCD34D]"
                >
                  You have 0 AI requests in your personal wallet. Ask your Company Admin to purchase or assign AI requests.
                </div>
              )}

              {error && (
                <div
                  role="alert"
                  data-testid="veylo-ai-error"
                  className="p-3 rounded-[8px] border border-[#E11D48]/30 dark:border-[#FB7185]/30 bg-rose-50 dark:bg-[#4C0519]/40 text-xs text-[#E11D48] dark:text-[#FB7185] flex flex-wrap items-center justify-between gap-2"
                >
                  <span>{error}</span>
                  {needsTopUp && (
                    resolvedIsAdmin ? (
                      <button
                        type="button"
                        onClick={() => setShowTopUp(true)}
                        className="px-2.5 py-1 rounded-[6px] bg-[#2563EB] text-white font-medium cursor-pointer"
                      >
                        Buy AI Requests
                      </button>
                    ) : (
                      <span className="text-[11px] font-medium">
                        Ask your Company Admin to purchase or assign AI requests.
                      </span>
                    )
                  )}
                </div>
              )}

              {/* CHAT TAB */}
              {captureMode === 'chat' && (
                <div className="space-y-3" data-testid="ai-chat-panel">
                  <div className="border border-[#E2E8F0] dark:border-[#1E293B] rounded-[8px] bg-[#F8FAFC] dark:bg-[#090D16] min-h-[220px] max-h-[340px] overflow-y-auto p-3.5 space-y-3">
                    {chatMessages.length === 0 ? (
                      <div className="min-h-[190px] flex flex-col justify-center items-center text-center px-3 space-y-3">
                        <p className="text-xs text-[#475569] dark:text-[#94A3B8]">
                          Ask <strong className="text-slate-900 dark:text-[#F8FAFC]">{VEYLO_AI_BRAND_NAME}</strong> about your pipeline, follow-ups, or deal strategy. Each request uses 1 AI credit.
                        </p>
                        <div className="flex flex-wrap justify-center gap-1.5">
                          {STARTER_PROMPTS.map((prompt) => (
                            <button
                              key={prompt}
                              type="button"
                              disabled={busy || aiDisabledByOptIn || aiUnavailable}
                              onClick={() => void handleSendChat(prompt)}
                              className="px-2.5 py-1.5 text-[11px] font-medium rounded-[6px] bg-white dark:bg-[#0F1623] border border-[#E2E8F0] dark:border-[#1E293B] text-slate-700 dark:text-[#F8FAFC] hover:border-[#2563EB]/40 cursor-pointer disabled:opacity-50"
                            >
                              {prompt}
                            </button>
                          ))}
                        </div>
                      </div>
                    ) : (
                      chatMessages.map((msg) => (
                        <div
                          key={msg.id}
                          className={`flex ${msg.role === 'user' ? 'justify-end' : 'justify-start'}`}
                        >
                          <div
                            className={`max-w-[85%] px-3 py-2 rounded-[8px] text-xs leading-relaxed whitespace-pre-wrap ${
                              msg.role === 'user'
                                ? 'bg-[#2563EB] dark:bg-[#3B82F6] text-white'
                                : 'bg-white dark:bg-[#0F1623] border border-[#E2E8F0] dark:border-[#1E293B] text-slate-900 dark:text-[#F8FAFC]'
                            }`}
                          >
                            {msg.content}
                          </div>
                        </div>
                      ))
                    )}
                    <div ref={chatEndRef} />
                  </div>

                  <form
                    onSubmit={(e) => {
                      e.preventDefault();
                      void handleSendChat();
                    }}
                    className="flex items-end gap-2"
                  >
                    <textarea
                      rows={2}
                      data-testid="ai-chat-input"
                      value={chatInput}
                      onChange={(e) => setChatInput(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' && !e.shiftKey) {
                          e.preventDefault();
                          void handleSendChat();
                        }
                      }}
                      placeholder="Ask Veylo AI anything about your sales workflow…"
                      className="flex-1 px-3 py-2 text-xs studio-input rounded-[6px] resize-none"
                    />
                    <button
                      type="submit"
                      data-testid="ai-chat-send-btn"
                      disabled={busy || !chatInput.trim() || aiDisabledByOptIn || aiUnavailable}
                      className="h-10 px-3.5 rounded-[6px] bg-[#2563EB] hover:bg-[#1D4ED8] dark:bg-[#3B82F6] text-white text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50 shrink-0"
                    >
                      <Send className="w-3.5 h-3.5" />
                      <span>Send</span>
                    </button>
                  </form>
                </div>
              )}

              {/* TEXT NOTE TAB */}
              {captureMode === 'text' && (
                <div className="space-y-3" data-testid="ai-text-panel">
                  <div className="flex flex-wrap items-center gap-1.5">
                    {SAMPLE_NOTES.map((sample) => (
                      <button
                        key={sample.label}
                        type="button"
                        onClick={() => setRawText(sample.text)}
                        className="px-2.5 py-1 text-[11px] font-medium rounded-[6px] border border-[#E2E8F0] dark:border-[#1E293B] bg-[#F1F5F9] dark:bg-[#161F30] text-slate-700 dark:text-[#F8FAFC] hover:border-[#2563EB]/40 cursor-pointer"
                      >
                        Load: {sample.label}
                      </button>
                    ))}
                  </div>
                  <textarea
                    rows={6}
                    data-testid="ai-note-textarea"
                    value={rawText}
                    onChange={(e) => setRawText(e.target.value)}
                    placeholder="Paste raw call notes, emails, or meeting summaries. Veylo AI will draft a Contact, Company, Deal, and follow-up Task for your review before saving."
                    className="w-full p-3 text-xs studio-input rounded-[6px] resize-y"
                  />
                </div>
              )}

              {/* VOICE TAB */}
              {captureMode === 'voice' && (
                <div className="space-y-3" data-testid="ai-voice-panel">
                  <div className="p-4 rounded-[8px] border border-[#E2E8F0] dark:border-[#1E293B] bg-[#F8FAFC] dark:bg-[#090D16] flex flex-wrap items-center justify-between gap-3">
                    <div className="flex items-center gap-2.5">
                      {!recording ? (
                        <button
                          type="button"
                          onClick={() => void handleStartRecording()}
                          className="px-3.5 py-2 rounded-[6px] bg-[#2563EB] hover:bg-[#1D4ED8] text-white text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer"
                        >
                          <Mic className="w-3.5 h-3.5" />
                          <span>Record Memo</span>
                        </button>
                      ) : (
                        <button
                          type="button"
                          onClick={handleStopRecording}
                          className="px-3.5 py-2 rounded-[6px] bg-[#E11D48] text-white text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer"
                        >
                          <Square className="w-3.5 h-3.5" />
                          <span>Stop ({formatTimer(recordSeconds)})</span>
                        </button>
                      )}
                      <label className="px-3 py-2 rounded-[6px] border border-[#E2E8F0] dark:border-[#1E293B] bg-white dark:bg-[#0F1623] text-xs font-medium text-slate-700 dark:text-[#F8FAFC] inline-flex items-center gap-1.5 cursor-pointer">
                        <Upload className="w-3.5 h-3.5" />
                        <span>Upload Audio</span>
                        <input
                          type="file"
                          accept="audio/*"
                          className="hidden"
                          onChange={(e) => handleAudioFileSelected(e.target.files?.[0])}
                        />
                      </label>
                    </div>
                    {audioLabel && (
                      <span className="text-[11px] font-mono text-[#475569] dark:text-[#94A3B8] truncate max-w-[200px]">
                        {audioLabel}
                      </span>
                    )}
                  </div>
                  {audioUrl && <audio controls src={audioUrl} className="w-full" />}
                  <textarea
                    rows={3}
                    value={rawText}
                    onChange={(e) => setRawText(e.target.value)}
                    placeholder="Optional extra context to include with your recording…"
                    className="w-full p-2.5 text-xs studio-input rounded-[6px]"
                  />
                </div>
              )}

              {/* PHOTO TAB */}
              {captureMode === 'photo' && (
                <div className="space-y-3" data-testid="ai-photo-panel">
                  <div
                    onDragOver={(e) => {
                      e.preventDefault();
                      setDragOver(true);
                    }}
                    onDragLeave={() => setDragOver(false)}
                    onDrop={(e) => {
                      e.preventDefault();
                      setDragOver(false);
                      handleImageSelected(e.dataTransfer.files?.[0]);
                    }}
                    className={`p-5 rounded-[8px] border border-dashed text-center space-y-2 ${
                      dragOver
                        ? 'border-[#2563EB] bg-blue-50/50 dark:bg-[#172554]/50'
                        : 'border-[#E2E8F0] dark:border-[#1E293B] bg-[#F8FAFC] dark:bg-[#090D16]'
                    }`}
                  >
                    {imageUrl ? (
                      <img
                        src={imageUrl}
                        alt="Uploaded business card or note"
                        className="max-h-48 mx-auto rounded-[6px] border border-[#E2E8F0] dark:border-[#1E293B]"
                      />
                    ) : (
                      <p className="text-xs text-[#475569] dark:text-[#94A3B8]">
                        Drop a business card photo or screenshot, paste from clipboard, or select a file.
                      </p>
                    )}
                    <label className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-[6px] border border-[#E2E8F0] dark:border-[#1E293B] bg-white dark:bg-[#0F1623] text-xs font-medium cursor-pointer">
                      <Upload className="w-3.5 h-3.5" />
                      <span>{imageFile ? 'Replace Image' : 'Choose Image'}</span>
                      <input
                        type="file"
                        accept="image/*"
                        className="hidden"
                        onChange={(e) => handleImageSelected(e.target.files?.[0])}
                      />
                    </label>
                  </div>
                  <textarea
                    rows={2}
                    value={rawText}
                    onChange={(e) => setRawText(e.target.value)}
                    placeholder="Optional notes to combine with the image…"
                    className="w-full p-2.5 text-xs studio-input rounded-[6px]"
                  />
                </div>
              )}

              {captureMode !== 'chat' && (
                <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-[#E2E8F0] dark:border-[#1E293B]">
                  <select
                    aria-label="Target pipeline"
                    value={selectedPipelineId}
                    onChange={(e) => setSelectedPipelineId(e.target.value)}
                    className="h-9 px-3 text-xs studio-input rounded-[6px]"
                  >
                    {pipelines.map((p) => (
                      <option key={p.id} value={p.id}>
                        Pipeline: {p.name}
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    data-testid="ai-extract-btn"
                    disabled={!canExtract || busy || aiDisabledByOptIn || aiUnavailable}
                    onClick={() => void handleExtract()}
                    className="h-9 px-4 rounded-[6px] bg-[#2563EB] hover:bg-[#1D4ED8] dark:bg-[#3B82F6] text-white text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                  >
                    <Sparkles className="w-3.5 h-3.5" />
                    <span>{extracting ? 'Processing…' : 'Extract for Review (1 credit)'}</span>
                  </button>
                </div>
              )}
            </div>
          </>
        ) : (
          /* EXPLICIT REVIEW & EDIT BEFORE SAVING TO BYOS */
          <form
            onSubmit={handleCreateRecords}
            data-testid="ai-extract-review"
            className="flex-1 min-h-0 overflow-y-auto p-5 space-y-4"
          >
            <div className="p-3 rounded-[8px] bg-[#F1F5F9] dark:bg-[#161F30] border border-[#E2E8F0] dark:border-[#1E293B] text-xs text-slate-700 dark:text-[#F8FAFC]">
              <strong>Review before saving:</strong> {extracted.summary}
            </div>

            {error && (
              <div className="p-2.5 rounded-[6px] border border-[#E11D48]/30 bg-rose-50 dark:bg-[#4C0519]/40 text-xs text-[#E11D48] dark:text-[#FB7185]">
                {error}
              </div>
            )}

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
              <div className="p-3 rounded-[8px] border border-[#E2E8F0] dark:border-[#1E293B] space-y-2">
                <p className="font-semibold text-slate-900 dark:text-[#F8FAFC]">Contact</p>
                <input
                  value={`${extracted.contact.firstName} ${extracted.contact.lastName}`.trim()}
                  onChange={(e) => {
                    const parts = e.target.value.split(/\s+/);
                    setExtracted({
                      ...extracted,
                      contact: {
                        ...extracted.contact,
                        firstName: parts[0] || '',
                        lastName: parts.slice(1).join(' '),
                      },
                    });
                  }}
                  placeholder="Full name"
                  className="w-full h-8 px-2.5 studio-input rounded-[6px]"
                />
                <input
                  value={extracted.contact.email}
                  onChange={(e) =>
                    setExtracted({
                      ...extracted,
                      contact: { ...extracted.contact, email: e.target.value },
                    })
                  }
                  placeholder="Email"
                  className="w-full h-8 px-2.5 studio-input rounded-[6px]"
                />
                <input
                  value={extracted.contact.phone}
                  onChange={(e) =>
                    setExtracted({
                      ...extracted,
                      contact: { ...extracted.contact, phone: e.target.value },
                    })
                  }
                  placeholder="Phone"
                  className="w-full h-8 px-2.5 studio-input rounded-[6px]"
                />
              </div>

              <div className="p-3 rounded-[8px] border border-[#E2E8F0] dark:border-[#1E293B] space-y-2">
                <p className="font-semibold text-slate-900 dark:text-[#F8FAFC]">Company &amp; Deal</p>
                <input
                  value={extracted.company.name}
                  onChange={(e) =>
                    setExtracted({
                      ...extracted,
                      company: { ...extracted.company, name: e.target.value },
                    })
                  }
                  placeholder="Company name"
                  className="w-full h-8 px-2.5 studio-input rounded-[6px]"
                />
                <input
                  value={extracted.deal.title}
                  onChange={(e) =>
                    setExtracted({
                      ...extracted,
                      deal: { ...extracted.deal, title: e.target.value },
                    })
                  }
                  placeholder="Deal title"
                  className="w-full h-8 px-2.5 studio-input rounded-[6px]"
                />
                <input
                  type="number"
                  value={extracted.deal.value}
                  onChange={(e) =>
                    setExtracted({
                      ...extracted,
                      deal: { ...extracted.deal, value: Number(e.target.value) || 0 },
                    })
                  }
                  placeholder="Deal value"
                  className="w-full h-8 px-2.5 font-mono tabular-nums studio-input rounded-[6px]"
                />
              </div>
            </div>

            <div className="p-3 rounded-[8px] border border-[#E2E8F0] dark:border-[#1E293B] space-y-2 text-xs">
              <p className="font-semibold text-slate-900 dark:text-[#F8FAFC]">Follow-up Task</p>
              <input
                value={extracted.task.subject}
                onChange={(e) =>
                  setExtracted({
                    ...extracted,
                    task: { ...extracted.task, subject: e.target.value },
                  })
                }
                placeholder="Task subject"
                className="w-full h-8 px-2.5 studio-input rounded-[6px]"
              />
            </div>

            <div className="flex items-center justify-between pt-2 border-t border-[#E2E8F0] dark:border-[#1E293B]">
              <button
                type="button"
                onClick={() => setExtracted(null)}
                className="px-3 py-2 text-xs font-medium text-[#475569] dark:text-[#94A3B8] hover:text-slate-900 dark:hover:text-[#F8FAFC] cursor-pointer"
              >
                Back to edit
              </button>
              <button
                type="submit"
                disabled={importing}
                data-testid="ai-confirm-save-btn"
                className="px-4 py-2 rounded-[6px] bg-[#2563EB] hover:bg-[#1D4ED8] text-white text-xs font-medium cursor-pointer disabled:opacity-50"
              >
                {importing ? 'Saving to workspace…' : 'Confirm & Save to CRM'}
              </button>
            </div>
          </form>
        )}
      </div>

      {showTopUp && (
        <AiTopUpModal
          workspaceId={workspaceId}
          isAdmin={resolvedIsAdmin}
          currentUid={currentUid}
          members={workspaceMembers}
          packs={aiStatus?.packs}
          onClose={() => {
            setShowTopUp(false);
            void refreshStatus();
          }}
        />
      )}
    </div>
  );
};
