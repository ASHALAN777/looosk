import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Camera,
  CheckCircle2,
  ExternalLink,
  FileText,
  MessageSquare,
  Mic,
  Plus,
  Send,
  Sparkles,
  Square,
  Trash2,
  Upload,
} from 'lucide-react';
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
import { UserAccessContext } from '../lib/rbac';
import {
  Activity,
  Company,
  Contact,
  CurrencyCode,
  Deal,
  PipelineDefinition,
  PriorityLevel,
  Quote,
  WorkspaceMember,
} from '../types/crm';
import { offsetDaysISO, todayISO } from '../utils/formatters';
import { AiProgressPanel } from './AiProgressPanel';
import { AiTopUpModal } from './AiTopUpModal';

interface VeyloAiWorkspaceViewProps {
  workspaceId: string;
  defaultCurrency: CurrencyCode;
  deals: Deal[];
  contacts: Contact[];
  companies: Company[];
  activities: Activity[];
  quotes: Quote[];
  pipelines?: PipelineDefinition[];
  crmContextSummary?: string;
  accessContext: UserAccessContext;
  staffVisibilityMode?: 'all' | 'assigned';
  aiEnabled?: boolean;
  isDemoMode?: boolean;
  isAdmin?: boolean;
  currentUid?: string;
  workspaceMembers?: WorkspaceMember[];
  actions: CrmActions;
  onSelectRecord?: (kind: 'contact' | 'company' | 'deal', id: string) => void;
  onOpenCaptureModal?: () => void;
  onOpenAiSettings?: () => void;
  onRequireAuth?: (featureName: string) => void;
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

const AI_TABS: Array<{
  id: CaptureMode;
  label: string;
  icon: React.ComponentType<{ className?: string }>;
}> = [
  { id: 'chat', label: 'Assistant', icon: MessageSquare },
  { id: 'text', label: 'Note Capture', icon: FileText },
  { id: 'voice', label: 'Voice Memo', icon: Mic },
  { id: 'photo', label: 'Photo / Card', icon: Camera },
];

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

export const VeyloAiWorkspaceView: React.FC<VeyloAiWorkspaceViewProps> = ({
  workspaceId,
  companies,
  pipelines = [],
  crmContextSummary,
  accessContext,
  aiEnabled = true,
  isDemoMode = false,
  isAdmin = false,
  currentUid = '',
  workspaceMembers = [],
  actions,
  onSelectRecord,
  onOpenAiSettings,
  onRequireAuth,
}) => {
  const [captureMode, setCaptureMode] = useState<CaptureMode>('chat');
  const [aiStatus, setAiStatus] = useState<AiStatusResponse | null>(null);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [showTopUp, setShowTopUp] = useState(false);

  // Assistant chat state
  const [chatMessages, setChatMessages] = useState<ChatUiMessage[]>([]);
  const [chatInput, setChatInput] = useState('');
  const [chatLoading, setChatLoading] = useState(false);
  const [includeCrmContext, setIncludeCrmContext] = useState(true);
  const chatEndRef = useRef<HTMLDivElement | null>(null);

  // Shared job progress & errors
  const [activeProgress, setActiveProgress] = useState<AiJobStatusResponse | null>(null);
  const [activeJobLabel, setActiveJobLabel] = useState<string>('');
  const [cancelling, setCancelling] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [needsTopUp, setNeedsTopUp] = useState(false);
  const [savedDealNotice, setSavedDealNotice] = useState<{ id: string; title: string } | null>(
    null
  );
  const abortRef = useRef<AbortController | null>(null);

  // Extraction state (Note Capture / Voice Memo / Photo)
  const [rawText, setRawText] = useState('');
  const [extracting, setExtracting] = useState(false);
  const [importing, setImporting] = useState(false);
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

  // Photo / business card state
  const [imageFile, setImageFile] = useState<File | null>(null);
  const [imageUrl, setImageUrl] = useState<string | null>(null);
  const [dragOver, setDragOver] = useState(false);

  audioUrlRef.current = audioUrl;
  imageUrlRef.current = imageUrl;

  useEffect(() => {
    if (pipelines.length > 0 && !pipelines.some((p) => p.id === selectedPipelineId)) {
      setSelectedPipelineId(pipelines[0].id);
    }
  }, [pipelines, selectedPipelineId]);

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
  }, [isDemoMode, workspaceId]);

  useEffect(() => {
    if (captureMode === 'chat') {
      chatEndRef.current?.scrollIntoView({ behavior: 'smooth' });
    }
  }, [chatMessages, chatLoading, activeProgress, captureMode]);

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

  const creditBalanceLabel = useMemo(() => {
    if (isDemoMode) return 'Sign in for credits';
    if (!aiStatus) return 'Checking…';
    return formatAiTaskBalanceText(aiStatus);
  }, [isDemoMode, aiStatus]);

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
    setSavedDealNotice(null);

    if (isDemoMode) {
      const userMsg: ChatUiMessage = {
        id: `msg_${Date.now().toString(36)}_u`,
        role: 'user',
        content: promptText,
      };
      const assistantMsg: ChatUiMessage = {
        id: `msg_${Date.now().toString(36)}_a`,
        role: 'assistant',
        content: `Sample ${VEYLO_AI_BRAND_NAME} Preview for "${promptText}":\n\n1. Top Priority: Review open deals in ${crmContextSummary || 'your active pipeline'}.\n2. Next Action: Send a concise value recap and propose a 15-minute review slot.\n\n(Sign in to use your workspace's Veylo AI credits.)`,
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
      if (!overridePrompt) setChatInput(promptText);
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
        if (audioUrlRef.current) URL.revokeObjectURL(audioUrlRef.current);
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
    if (audioUrlRef.current) URL.revokeObjectURL(audioUrlRef.current);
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
    if (imageUrlRef.current) URL.revokeObjectURL(imageUrlRef.current);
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
          setExtracted(null);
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
    setSavedDealNotice(null);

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

      const dealTitle =
        extracted.deal.title || `${companyName || extracted.contact.firstName} Opportunity`;

      const dealId = await actions.createDeal({
        pipelineId: selectedPipeline?.id || 'pipe_sales',
        title: dealTitle,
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
          dueDate: offsetDaysISO(
            Math.max(0, Math.min(30, Number(extracted.task.daysFromToday) || 1))
          ),
          outcome: '',
          contactId,
          contactName: `${extracted.contact.firstName} ${extracted.contact.lastName}`.trim(),
          companyId,
          companyName,
          dealId,
          dealTitle,
        });
      }

      setExtracted(null);
      setRawText('');
      setSavedDealNotice({ id: dealId, title: dealTitle });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to save extracted records.');
    } finally {
      setImporting(false);
    }
  };

  return (
    <div
      className="w-full max-w-none space-y-4"
      data-testid="veylo-ai-workspace-view"
      onPaste={handlePasteImage}
    >
      {/* Flush Zero-Gap Sticky Header + Equal-Width 4-Tab Bar */}
      <div className="sticky top-14 sm:top-16 z-20 -mt-4 sm:-mt-5 lg:-mt-6 -mx-4 sm:-mx-5 lg:-mx-6 bg-white dark:bg-[#0F1623] border-b border-slate-200 dark:border-[#1E293B]">
        <div className="px-4 sm:px-5 lg:px-6 py-2.5 flex flex-wrap items-center justify-between gap-2.5">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-8 h-8 rounded-[8px] bg-[#EFF6FF] dark:bg-[#172554] flex items-center justify-center shrink-0">
              <Sparkles className="w-4 h-4 text-[#2563EB] dark:text-[#60A5FA]" />
            </div>
            <div className="min-w-0">
              <h1 className="text-base font-semibold font-display tracking-[-0.02em] text-slate-900 dark:text-slate-100 truncate">
                {VEYLO_AI_BRAND_NAME}
              </h1>
              <p className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
                Chat assistant, note capture, voice memos, and business card scanning
              </p>
            </div>
          </div>

          <button
            type="button"
            data-testid="ai-workspace-balance-btn"
            onClick={() => {
              if (isDemoMode) {
                onRequireAuth?.(VEYLO_AI_BRAND_NAME);
                return;
              }
              if (resolvedIsAdmin) {
                setShowTopUp(true);
              } else {
                onOpenAiSettings?.();
              }
            }}
            className="min-h-[40px] px-3.5 py-1.5 rounded-[8px] border border-slate-200 dark:border-[#1E293B] bg-slate-50 dark:bg-[#161F30] hover:border-blue-500/50 transition-colors inline-flex items-center gap-2.5 cursor-pointer shrink-0"
          >
            <span className="text-[10px] uppercase tracking-wider font-semibold text-slate-500 dark:text-slate-400">
              AI Credits Remaining
            </span>
            <span className="text-xs font-mono tabular-nums font-semibold text-slate-900 dark:text-blue-300">
              {creditBalanceLabel}
            </span>
            {!isDemoMode && resolvedIsAdmin && (
              <Plus className="w-3.5 h-3.5 text-blue-600 dark:text-blue-400" />
            )}
          </button>
        </div>

        <div
          role="tablist"
          aria-label="Veylo AI tools"
          data-testid="veylo-ai-tab-bar"
          className="flex items-stretch overflow-x-auto no-scrollbar border-t border-slate-200 dark:border-[#1E293B]"
        >
          {AI_TABS.map((tab) => {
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
                  setExtracted(null);
                  setSavedDealNotice(null);
                  setCaptureMode(tab.id);
                }}
                className={`min-h-[44px] flex-none sm:flex-1 px-4 py-2.5 text-xs font-medium inline-flex items-center justify-center text-center gap-1.5 border-b-2 transition-colors whitespace-nowrap shrink-0 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 ${
                  active
                    ? 'border-blue-600 dark:border-blue-400 text-blue-700 dark:text-blue-400 bg-blue-50/40 dark:bg-[#161F30]'
                    : 'border-transparent text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100 hover:bg-slate-50 dark:hover:bg-[#161F30]/60'
                }`}
              >
                <Icon className="w-3.5 h-3.5 shrink-0" />
                <span>{tab.label}</span>
              </button>
            );
          })}
        </div>
      </div>

      {/* Main Single-Column Workspace */}
      <div className="max-w-4xl mx-auto space-y-4">
        {isDemoMode && (
          <div className="p-3 rounded-[8px] bg-blue-50/80 dark:bg-[#172554] border border-blue-200 dark:border-[#1E293B] text-xs text-blue-900 dark:text-blue-200 flex flex-wrap items-center justify-between gap-2">
            <span>
              <strong className="text-blue-950 dark:text-slate-100">Preview Mode:</strong> Try the chatbot or sample extraction in memory.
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
          <div className="p-3 rounded-[8px] bg-amber-50 dark:bg-[#451A03]/50 border border-amber-200 dark:border-amber-500/30 text-xs text-amber-950 dark:text-amber-300 flex flex-wrap items-center justify-between gap-2">
            <span>Veylo AI is switched off in your workspace preferences.</span>
            {onOpenAiSettings && (
              <button
                type="button"
                onClick={onOpenAiSettings}
                className="font-semibold underline cursor-pointer"
              >
                Manage in Settings
              </button>
            )}
          </div>
        )}

        {aiUnavailable && (
          <div className="p-3 rounded-[8px] bg-rose-50 dark:bg-[#4C0519]/40 border border-rose-300/60 dark:border-rose-500/30 text-xs text-rose-700 dark:text-rose-300">
            {aiStatus?.globalPaused
              ? 'Veylo AI is temporarily paused for maintenance. No credit will be deducted.'
              : !aiStatus?.memberAiAccessEnabled
                ? 'Veylo AI access is disabled for your account. Contact your Company Admin.'
                : 'Veylo AI is currently disabled for this workspace.'}
          </div>
        )}

        {statusError && !isDemoMode && (
          <div className="p-2.5 rounded-[6px] border border-amber-200 dark:border-amber-500/30 bg-amber-50 dark:bg-[#451A03]/40 text-xs text-amber-900 dark:text-amber-300">
            {statusError}
          </div>
        )}

        {savedDealNotice && (
          <div className="p-3 rounded-[8px] border border-emerald-200 dark:border-emerald-500/30 bg-emerald-50 dark:bg-[#064E3B]/40 text-xs text-emerald-800 dark:text-emerald-200 flex flex-wrap items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5">
              <CheckCircle2 className="w-4 h-4 shrink-0" />
              <span>
                Saved to CRM: <strong>{savedDealNotice.title}</strong>
              </span>
            </span>
            {onSelectRecord && (
              <button
                type="button"
                onClick={() => onSelectRecord('deal', savedDealNotice.id)}
                className="inline-flex items-center gap-1 font-semibold underline cursor-pointer"
              >
                <span>Open Deal</span>
                <ExternalLink className="w-3.5 h-3.5" />
              </button>
            )}
          </div>
        )}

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
            className="p-3 rounded-[8px] bg-rose-50 dark:bg-[#4C0519]/40 border border-rose-300/60 dark:border-rose-500/30 text-xs text-rose-700 dark:text-rose-300"
          >
            AI usage on your wallet is temporarily paused due to a refund or payment dispute shortfall ({aiStatus.shortfallCredits || 0} credits).
          </div>
        )}

        {!isDemoMode && !resolvedIsAdmin && aiStatus && aiStatus.availableRequests === 0 && !aiStatus.aiRefundHold && (
          <div
            data-testid="staff-zero-credits-banner"
            className="p-3 rounded-[8px] bg-amber-50 dark:bg-[#451A03]/40 border border-amber-200 dark:border-amber-500/30 text-xs text-amber-950 dark:text-amber-200"
          >
            You have 0 AI requests in your personal wallet. Ask your Company Admin to purchase or assign AI requests for your account.
          </div>
        )}

        {error && (
          <div
            data-testid="veylo-ai-error"
            className="p-3 rounded-[8px] border border-rose-300/60 dark:border-rose-500/30 bg-rose-50 dark:bg-[#4C0519]/40 text-xs text-rose-700 dark:text-rose-300 flex flex-wrap items-center justify-between gap-2"
          >
            <span>{error}</span>
            {needsTopUp && (
              resolvedIsAdmin ? (
                <button
                  type="button"
                  onClick={() => setShowTopUp(true)}
                  className="px-3 py-1.5 rounded-[6px] bg-blue-600 hover:bg-blue-700 text-white font-medium cursor-pointer"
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

        {/* TAB 1: SIMPLE ASSISTANT CHATBOT */}
        {captureMode === 'chat' && (
          <section
            data-testid="ai-chat-panel"
            className="studio-card p-4 sm:p-5 space-y-3"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-xs text-slate-600 dark:text-slate-400">
                Ask <strong className="text-slate-900 dark:text-slate-100">{VEYLO_AI_BRAND_NAME}</strong> about your pipeline, follow-ups, or deal strategy. Each message uses 1 AI credit.
              </p>
              <div className="flex items-center gap-3">
                {crmContextSummary && (
                  <label className="inline-flex items-center gap-1.5 text-xs text-slate-600 dark:text-slate-400 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={includeCrmContext}
                      onChange={(e) => setIncludeCrmContext(e.target.checked)}
                      className="rounded border-slate-300 dark:border-[#1E293B]"
                    />
                    <span>Use workspace summary</span>
                  </label>
                )}
                {chatMessages.length > 0 && (
                  <button
                    type="button"
                    onClick={() => setChatMessages([])}
                    className="inline-flex items-center gap-1 text-xs text-slate-500 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100 cursor-pointer"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                    <span>Clear</span>
                  </button>
                )}
              </div>
            </div>

            <div className="border border-slate-200 dark:border-[#1E293B] rounded-[8px] bg-slate-50 dark:bg-[#090D16] min-h-[300px] max-h-[55vh] overflow-y-auto p-4 space-y-3">
              {chatMessages.length === 0 ? (
                <div className="min-h-[260px] flex flex-col justify-center items-center text-center px-3 space-y-4">
                  <div className="w-10 h-10 rounded-[10px] bg-white dark:bg-[#0F1623] border border-slate-200 dark:border-[#1E293B] flex items-center justify-center">
                    <MessageSquare className="w-5 h-5 text-blue-600 dark:text-blue-400" />
                  </div>
                  <div className="space-y-1 max-w-md">
                    <p className="text-sm font-medium text-slate-900 dark:text-slate-100">
                      How can I help with your CRM today?
                    </p>
                    <p className="text-xs text-slate-500 dark:text-slate-400">
                      Start with a question below or type your own prompt.
                    </p>
                  </div>
                  <div className="flex flex-wrap justify-center gap-2">
                    {STARTER_PROMPTS.map((prompt) => (
                      <button
                        key={prompt}
                        type="button"
                        disabled={busy || aiDisabledByOptIn || aiUnavailable}
                        onClick={() => void handleSendChat(prompt)}
                        className="min-h-[40px] px-3 py-2 text-xs font-medium rounded-[8px] bg-white dark:bg-[#0F1623] border border-slate-200 dark:border-[#1E293B] text-slate-700 dark:text-slate-100 hover:border-blue-500/50 transition-colors cursor-pointer disabled:opacity-50"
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
                      className={`max-w-[85%] px-3.5 py-2.5 rounded-[8px] text-xs leading-relaxed whitespace-pre-wrap ${
                        msg.role === 'user'
                          ? 'bg-blue-600 dark:bg-blue-500 text-white'
                          : 'bg-white dark:bg-[#0F1623] border border-slate-200 dark:border-[#1E293B] text-slate-900 dark:text-slate-100'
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
              className="flex flex-col sm:flex-row sm:items-end gap-2"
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
                className="flex-1 px-3 py-2.5 text-xs studio-input rounded-[8px] resize-none"
              />
              <button
                type="submit"
                data-testid="ai-chat-send-btn"
                disabled={busy || !chatInput.trim() || aiDisabledByOptIn || aiUnavailable}
                className="min-h-[44px] px-4 rounded-[8px] bg-blue-600 hover:bg-blue-700 dark:bg-blue-500 dark:hover:bg-blue-600 text-white text-xs font-medium inline-flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-50 shrink-0"
              >
                <Send className="w-3.5 h-3.5" />
                <span>Send</span>
              </button>
            </form>
          </section>
        )}

        {/* TABS 2, 3, 4: EXTRACTION TOOLS OR REVIEW FORM */}
        {captureMode !== 'chat' && !extracted && (
          <section className="studio-card p-4 sm:p-5 space-y-4">
            {captureMode === 'text' && (
              <div className="space-y-3" data-testid="ai-text-panel">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="text-xs text-slate-600 dark:text-slate-400">
                    Paste call notes, emails, or meeting summaries to draft CRM records for review.
                  </p>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {SAMPLE_NOTES.map((sample) => (
                      <button
                        key={sample.label}
                        type="button"
                        onClick={() => setRawText(sample.text)}
                        className="px-2.5 py-1.5 text-[11px] font-medium rounded-[6px] border border-slate-200 dark:border-[#1E293B] bg-slate-50 dark:bg-[#161F30] text-slate-700 dark:text-slate-100 hover:border-blue-500/40 cursor-pointer"
                      >
                        Load: {sample.label}
                      </button>
                    ))}
                  </div>
                </div>
                <textarea
                  rows={7}
                  data-testid="ai-note-textarea"
                  value={rawText}
                  onChange={(e) => setRawText(e.target.value)}
                  placeholder="Paste raw call notes, emails, or meeting summaries. Veylo AI will draft a Contact, Company, Deal, and follow-up Task for your review before saving."
                  className="w-full p-3 text-xs studio-input rounded-[8px] resize-y"
                />
              </div>
            )}

            {captureMode === 'voice' && (
              <div className="space-y-3" data-testid="ai-voice-panel">
                <p className="text-xs text-slate-600 dark:text-slate-400">
                  Record a quick voice memo or upload an audio clip to transcribe and extract CRM records.
                </p>
                <div className="p-4 rounded-[8px] border border-slate-200 dark:border-[#1E293B] bg-slate-50 dark:bg-[#090D16] flex flex-wrap items-center justify-between gap-3">
                  <div className="flex flex-wrap items-center gap-2.5">
                    {!recording ? (
                      <button
                        type="button"
                        onClick={() => void handleStartRecording()}
                        className="min-h-[44px] px-4 py-2 rounded-[8px] bg-blue-600 hover:bg-blue-700 text-white text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer"
                      >
                        <Mic className="w-3.5 h-3.5" />
                        <span>Record Memo</span>
                      </button>
                    ) : (
                      <button
                        type="button"
                        onClick={handleStopRecording}
                        className="min-h-[44px] px-4 py-2 rounded-[8px] bg-rose-600 hover:bg-rose-700 text-white text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer"
                      >
                        <Square className="w-3.5 h-3.5" />
                        <span>Stop ({formatTimer(recordSeconds)})</span>
                      </button>
                    )}
                    <label className="min-h-[44px] px-4 py-2 rounded-[8px] border border-slate-200 dark:border-[#1E293B] bg-white dark:bg-[#0F1623] text-xs font-medium text-slate-700 dark:text-slate-100 inline-flex items-center gap-1.5 cursor-pointer hover:border-blue-500/40">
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
                    <span className="text-[11px] font-mono text-slate-600 dark:text-slate-400 truncate max-w-[240px]">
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
                  className="w-full p-3 text-xs studio-input rounded-[8px]"
                />
              </div>
            )}

            {captureMode === 'photo' && (
              <div className="space-y-3" data-testid="ai-photo-panel">
                <p className="text-xs text-slate-600 dark:text-slate-400">
                  Upload, drop, or paste a business card photo or screenshot to extract contact and deal details.
                </p>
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
                  className={`p-6 rounded-[8px] border border-dashed text-center space-y-3 transition-colors ${
                    dragOver
                      ? 'border-blue-500 bg-blue-50/50 dark:bg-[#172554]/50'
                      : 'border-slate-300 dark:border-[#1E293B] bg-slate-50 dark:bg-[#090D16]'
                  }`}
                >
                  {imageUrl ? (
                    <img
                      src={imageUrl}
                      alt="Uploaded business card or note"
                      className="max-h-56 mx-auto rounded-[6px] border border-slate-200 dark:border-[#1E293B]"
                    />
                  ) : (
                    <p className="text-xs text-slate-600 dark:text-slate-400">
                      Drop a business card photo or screenshot, paste from clipboard, or select a file.
                    </p>
                  )}
                  <label className="min-h-[40px] inline-flex items-center gap-1.5 px-4 py-2 rounded-[8px] border border-slate-200 dark:border-[#1E293B] bg-white dark:bg-[#0F1623] text-xs font-medium text-slate-700 dark:text-slate-100 hover:border-blue-500/40 cursor-pointer">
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
                  className="w-full p-3 text-xs studio-input rounded-[8px]"
                />
              </div>
            )}

            <div className="flex flex-wrap items-center justify-between gap-2.5 pt-3 border-t border-slate-200 dark:border-[#1E293B]">
              <select
                aria-label="Target pipeline"
                value={selectedPipelineId}
                onChange={(e) => setSelectedPipelineId(e.target.value)}
                className="min-h-[40px] px-3 text-xs studio-input rounded-[8px]"
              >
                {pipelines.length > 0 ? (
                  pipelines.map((p) => (
                    <option key={p.id} value={p.id}>
                      Pipeline: {p.name}
                    </option>
                  ))
                ) : (
                  <option value="pipe_sales">Pipeline: Default</option>
                )}
              </select>
              <button
                type="button"
                data-testid="ai-extract-btn"
                disabled={!canExtract || busy || aiDisabledByOptIn || aiUnavailable}
                onClick={() => void handleExtract()}
                className="min-h-[44px] px-4 rounded-[8px] bg-blue-600 hover:bg-blue-700 dark:bg-blue-500 dark:hover:bg-blue-600 text-white text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
              >
                <Sparkles className="w-3.5 h-3.5" />
                <span>{extracting ? 'Processing…' : 'Extract for Review (1 credit)'}</span>
              </button>
            </div>
          </section>
        )}

        {/* REVIEW & EDIT EXTRACTED RECORDS BEFORE SAVING */}
        {captureMode !== 'chat' && extracted && (
          <form
            onSubmit={handleCreateRecords}
            data-testid="ai-extract-review"
            className="studio-card p-4 sm:p-5 space-y-4"
          >
            <div className="p-3 rounded-[8px] bg-slate-50 dark:bg-[#161F30] border border-slate-200 dark:border-[#1E293B] text-xs text-slate-700 dark:text-slate-100">
              <strong>Review before saving:</strong> {extracted.summary}
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-3 text-xs">
              <div className="p-3.5 rounded-[8px] border border-slate-200 dark:border-[#1E293B] space-y-2.5 bg-white dark:bg-[#090D16]">
                <p className="font-semibold text-slate-900 dark:text-slate-100">Contact</p>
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
                  className="w-full h-9 px-2.5 studio-input rounded-[6px]"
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
                  className="w-full h-9 px-2.5 studio-input rounded-[6px]"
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
                  className="w-full h-9 px-2.5 studio-input rounded-[6px]"
                />
              </div>

              <div className="p-3.5 rounded-[8px] border border-slate-200 dark:border-[#1E293B] space-y-2.5 bg-white dark:bg-[#090D16]">
                <p className="font-semibold text-slate-900 dark:text-slate-100">
                  Company &amp; Deal
                </p>
                <input
                  value={extracted.company.name}
                  onChange={(e) =>
                    setExtracted({
                      ...extracted,
                      company: { ...extracted.company, name: e.target.value },
                    })
                  }
                  placeholder="Company name"
                  className="w-full h-9 px-2.5 studio-input rounded-[6px]"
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
                  className="w-full h-9 px-2.5 studio-input rounded-[6px]"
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
                  className="w-full h-9 px-2.5 font-mono tabular-nums studio-input rounded-[6px]"
                />
              </div>
            </div>

            <div className="p-3.5 rounded-[8px] border border-slate-200 dark:border-[#1E293B] space-y-2 bg-white dark:bg-[#090D16] text-xs">
              <p className="font-semibold text-slate-900 dark:text-slate-100">Follow-up Task</p>
              <input
                value={extracted.task.subject}
                onChange={(e) =>
                  setExtracted({
                    ...extracted,
                    task: { ...extracted.task, subject: e.target.value },
                  })
                }
                placeholder="Task subject"
                className="w-full h-9 px-2.5 studio-input rounded-[6px]"
              />
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 pt-3 border-t border-slate-200 dark:border-[#1E293B]">
              <button
                type="button"
                onClick={() => setExtracted(null)}
                className="min-h-[40px] px-3 py-2 text-xs font-medium text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100 cursor-pointer"
              >
                Back to edit
              </button>
              <button
                type="submit"
                disabled={importing}
                data-testid="ai-confirm-save-btn"
                className="min-h-[44px] px-4 py-2 rounded-[8px] bg-blue-600 hover:bg-blue-700 text-white text-xs font-medium cursor-pointer disabled:opacity-50"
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
          currentUid={currentUid || accessContext.uid || 'local'}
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
