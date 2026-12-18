import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Camera,
  FileText,
  Lock,
  MessageSquare,
  Mic,
  Plus,
  Send,
  Sparkles,
  Square,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { CrmActions } from '../hooks/useCrmData';
import { getAiAuthRequestHeaders } from '../lib/authHeaders';
import { useByokApiKey } from '../lib/byokKeyMemory';
import {
  AiChatModelConfig,
  AiModelCapability,
  AiModelProvider,
  BUILT_IN_AI_MODELS,
  BUILT_IN_SPEECH_MODELS,
  ChatTurnMessage,
  getActiveAiSelection,
  loadSavedCustomModels,
  loadSelectedModelId,
  loadSelectedSpeechModelId,
  saveCustomModels,
  saveSelectedModelId,
  saveSelectedSpeechModelId,
  validateCustomModelInput,
} from '../lib/aiModels';
import { Company, PipelineDefinition, PriorityLevel } from '../types/crm';
import { offsetDaysISO, todayISO } from '../utils/formatters';
import { ByokSessionKeyPanel } from './ByokSessionKeyPanel';
import { SelectedRecord } from './RecordDetailDrawer';

interface AiCopilotModalProps {
  pipelines: PipelineDefinition[];
  companies: Company[];
  actions: CrmActions;
  crmContextSummary?: string;
  aiLocked?: boolean;
  aiEnabled?: boolean;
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
  modelLabel?: string;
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
  aiLocked = false,
  aiEnabled = true,
  onOpenAiSettings,
  isDemoMode = false,
  onRequireAuth,
  onClose,
  onCreated,
}) => {
  const { hasKey: hasByokKey } = useByokApiKey();
  const [captureMode, setCaptureMode] = useState<CaptureMode>('chat');

  // Custom AI Chat & Model Registry State
  const [customModels, setCustomModels] = useState<AiChatModelConfig[]>(() =>
    loadSavedCustomModels({ isDemoMode })
  );
  const [selectedModelId, setSelectedModelId] = useState<string>(() =>
    loadSelectedModelId({ isDemoMode })
  );
  const [selectedSpeechModelId, setSelectedSpeechModelId] = useState<string>(() =>
    loadSelectedSpeechModelId({ isDemoMode })
  );
  const [showAddModelForm, setShowAddModelForm] = useState(false);
  const [newModelLabel, setNewModelLabel] = useState('');
  const [newModelId, setNewModelId] = useState('');
  const [newModelProvider, setNewModelProvider] = useState<AiModelProvider>('custom-api');
  const [newModelCapability, setNewModelCapability] = useState<AiModelCapability>('general');
  const [newModelEndpointUrl, setNewModelEndpointUrl] = useState('');
  const [newModelSystemPrompt, setNewModelSystemPrompt] = useState('');
  const [modelFormError, setModelFormError] = useState<string | null>(null);

  const [chatMessages, setChatMessages] = useState<ChatUiMessage[]>([]);
  const [chatInput, setChatInput] = useState('');
  const [chatLoading, setChatLoading] = useState(false);
  const [includeCrmContext, setIncludeCrmContext] = useState(false);
  const [serverCapabilities, setServerCapabilities] = useState<{
    geminiConfigured: boolean;
    customApiConfigured: boolean;
    customApiHasDefaultUrl: boolean;
    byokRequired: boolean;
  } | null>(null);
  const chatEndRef = useRef<HTMLDivElement | null>(null);

  // CRM Extraction State
  const [rawText, setRawText] = useState('');
  const [extracting, setExtracting] = useState(false);
  const [importing, setImporting] = useState(false);
  const [error, setError] = useState<string | null>(null);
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

  const generalCustomModels = useMemo(
    () => customModels.filter((m) => m.capability !== 'speech'),
    [customModels]
  );

  const speechCustomModels = useMemo(
    () => customModels.filter((m) => m.capability === 'speech'),
    [customModels]
  );

  const allModels = useMemo(
    () => [...BUILT_IN_AI_MODELS, ...generalCustomModels],
    [generalCustomModels]
  );

  const allSpeechModels = useMemo(
    () => [...BUILT_IN_SPEECH_MODELS, ...speechCustomModels],
    [speechCustomModels]
  );

  const activeModel = useMemo(
    () => allModels.find((m) => m.id === selectedModelId) || allModels[0],
    [allModels, selectedModelId]
  );

  const activeSpeechModel = useMemo(
    () => allSpeechModels.find((m) => m.id === selectedSpeechModelId) || allSpeechModels[0],
    [allSpeechModels, selectedSpeechModelId]
  );

  const selectedPipeline =
    pipelines.find((p) => p.id === selectedPipelineId) || pipelines[0];
  const stageOptions = selectedPipeline?.stages || [];

  const aiCapabilitiesFetchedRef = useRef(false);
  useEffect(() => {
    if (aiCapabilitiesFetchedRef.current) return;
    aiCapabilitiesFetchedRef.current = true;
    let active = true;
    fetch('/api/ai/models')
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (active && data && typeof data === 'object') {
          setServerCapabilities({
            geminiConfigured: Boolean(data.geminiConfigured),
            customApiConfigured: Boolean(data.customApiConfigured),
            customApiHasDefaultUrl: Boolean(data.customApiHasDefaultUrl),
            byokRequired: Boolean(data.byokRequired),
          });
        }
      })
      .catch(() => {
        // Ignore capability probe failures
      });
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    chatEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [chatMessages, chatLoading]);

  useEffect(() => {
    return () => {
      if (timerRef.current) {
        window.clearInterval(timerRef.current);
        timerRef.current = null;
      }
      if (mediaRecorderRef.current) {
        mediaRecorderRef.current.ondataavailable = null;
        mediaRecorderRef.current.onstop = null;
        if (mediaRecorderRef.current.state !== 'inactive') {
          try {
            mediaRecorderRef.current.stop();
          } catch {
            // ignore stop errors on teardown
          }
        }
        mediaRecorderRef.current = null;
      }
      if (mediaStreamRef.current) {
        mediaStreamRef.current.getTracks().forEach((t) => t.stop());
        mediaStreamRef.current = null;
      }
      if (audioUrlRef.current) {
        URL.revokeObjectURL(audioUrlRef.current);
        audioUrlRef.current = null;
      }
      if (imageUrlRef.current) {
        URL.revokeObjectURL(imageUrlRef.current);
        imageUrlRef.current = null;
      }
    };
  }, []);

  const handleSelectModel = (modelConfigId: string) => {
    setSelectedModelId(modelConfigId);
    saveSelectedModelId(modelConfigId, { isDemoMode });
    setError(null);
  };

  const handleSelectSpeechModel = (modelConfigId: string) => {
    setSelectedSpeechModelId(modelConfigId);
    saveSelectedSpeechModelId(modelConfigId, { isDemoMode });
    setError(null);
  };

  const handleAddCustomModel = (e: React.FormEvent) => {
    e.preventDefault();
    if (isDemoMode) {
      onRequireAuth?.('BYOK AI Model Configuration');
      return;
    }
    setModelFormError(null);
    const result = validateCustomModelInput({
      label: newModelLabel,
      modelId: newModelId,
      provider: newModelProvider,
      capability: newModelCapability,
      endpointUrl: newModelProvider === 'custom-api' ? newModelEndpointUrl : undefined,
      systemPrompt: newModelSystemPrompt,
    });

    if (!result.ok) {
      setModelFormError(result.error);
      return;
    }

    const updated = [...customModels, result.model];
    setCustomModels(updated);
    saveCustomModels(updated, { isDemoMode });
    if (result.model.capability === 'speech') {
      handleSelectSpeechModel(result.model.id);
    } else {
      handleSelectModel(result.model.id);
    }
    setNewModelLabel('');
    setNewModelId('');
    setNewModelCapability('general');
    setNewModelEndpointUrl('');
    setNewModelSystemPrompt('');
    setShowAddModelForm(false);
  };

  const handleDeleteCustomModel = (modelConfigId: string) => {
    const updated = customModels.filter((m) => m.id !== modelConfigId);
    setCustomModels(updated);
    saveCustomModels(updated, { isDemoMode });
    if (selectedModelId === modelConfigId) {
      handleSelectModel(BUILT_IN_AI_MODELS[0].id);
    }
    if (selectedSpeechModelId === modelConfigId) {
      handleSelectSpeechModel(BUILT_IN_SPEECH_MODELS[0].id);
    }
  };

  const modelMissingKey = serverCapabilities
    ? activeModel.provider === 'gemini'
      ? !hasByokKey && !serverCapabilities.geminiConfigured
      : !hasByokKey && !serverCapabilities.customApiConfigured
    : !hasByokKey && aiLocked;
  const aiDisabledByOptIn = !isDemoMode && !aiEnabled;
  const effectiveAiLocked = isDemoMode
    ? false
    : Boolean(aiDisabledByOptIn || (!hasByokKey && (aiLocked || serverCapabilities?.byokRequired)) || modelMissingKey);

  const handleSendChat = async (overridePrompt?: string) => {
    const promptText = (overridePrompt ?? chatInput).trim();
    if (aiDisabledByOptIn || effectiveAiLocked || !promptText || chatLoading) return;

    setError(null);
    const userMsg: ChatUiMessage = {
      id: `msg_${Date.now().toString(36)}_u`,
      role: 'user',
      content: promptText,
    };
    const nextHistory = [...chatMessages, userMsg];
    setChatMessages(nextHistory);
    if (!overridePrompt) setChatInput('');

    if (isDemoMode) {
      const assistantMsg: ChatUiMessage = {
        id: `msg_${Date.now().toString(36)}_a`,
        role: 'assistant',
        content: `Sample AI Demo Response for "${promptText}":\n\n1. Top Priority: Follow up with overdue/closing deals in your active pipeline (${crmContextSummary || 'Demo Pipeline'}).\n2. Next Action: Send a brief value recap and lock in a 15-minute review call.\n\n(Sign up for a free account to connect your own Gemini or custom API key for live AI responses.)`,
        modelLabel: 'Sample AI Demo (Sign up for BYOK)',
      };
      setChatMessages((prev) => [...prev, assistantMsg]);
      return;
    }
    setChatLoading(true);

    try {
      const headers = await getAiAuthRequestHeaders({ 'Content-Type': 'application/json' });
      const res = await fetch('/api/ai/chat', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          provider: activeModel.provider,
          modelId: activeModel.modelId,
          endpointUrl: activeModel.endpointUrl,
          systemPrompt: activeModel.systemPrompt,
          crmContext: includeCrmContext ? crmContextSummary : undefined,
          messages: nextHistory.map((m) => ({ role: m.role, content: m.content })),
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data?.error || 'Unable to generate response from the selected AI model.');
        return;
      }

      const assistantMsg: ChatUiMessage = {
        id: `msg_${Date.now().toString(36)}_a`,
        role: 'assistant',
        content: String(data.reply || ''),
        modelLabel: `${activeModel.label} (${activeModel.modelId})`,
      };
      setChatMessages((prev) => [...prev, assistantMsg]);
    } catch {
      setError('Network error reaching AI chat service.');
    } finally {
      setChatLoading(false);
    }
  };

  const stopMicTracks = () => {
    if (timerRef.current) {
      window.clearInterval(timerRef.current);
      timerRef.current = null;
    }
    if (mediaStreamRef.current) {
      mediaStreamRef.current.getTracks().forEach((t) => t.stop());
      mediaStreamRef.current = null;
    }
  };

  const handleStartRecording = async () => {
    setError(null);
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
      setError('Live microphone recording is not supported in this browser. Upload an audio memo file instead.');
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      mediaStreamRef.current = stream;

      const preferredTypes = [
        'audio/webm;codecs=opus',
        'audio/webm',
        'audio/mp4',
        'audio/ogg',
      ];
      const supportedType = preferredTypes.find((t) => MediaRecorder.isTypeSupported(t)) || '';
      const recorder = supportedType
        ? new MediaRecorder(stream, { mimeType: supportedType })
        : new MediaRecorder(stream);

      const chunks: BlobPart[] = [];
      recorder.ondataavailable = (ev) => {
        if (ev.data && ev.data.size > 0) chunks.push(ev.data);
      };
      recorder.onstop = () => {
        const mime = recorder.mimeType || supportedType || 'audio/webm';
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
      timerRef.current = window.setInterval(() => {
        setRecordSeconds((s) => s + 1);
      }, 1000);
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
      setError('Audio file is over 8 MB. Please trim it under 8 MB before extracting.');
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
      setError('Image is over 8 MB. Please use a smaller photo or screenshot.');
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
      const item = items[i];
      if (item.type.startsWith('image/')) {
        const file = item.getAsFile();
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
    if (effectiveAiLocked || !canExtract) return;
    if (isDemoMode) {
      setError(null);
      setExtracted({
        summary:
          'Sample AI Demo Extraction — Previewed in memory without an API key. Sign up to connect your own Gemini/custom key.',
        contact: {
          firstName: 'Maya',
          lastName: 'Lin',
          email: 'maya@harborroasters.com',
          phone: '+1 206 555 0144',
          jobTitle: 'VP Operations',
          notes: rawText.trim().slice(0, 240) || 'Captured from Sample AI Demo.',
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
          notes: '6-month B2B wholesale portal & branding retainer (Sample AI Demo).',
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
    setError(null);
    try {
      let mediaBase64 = '';
      let mediaMimeType = '';

      if (captureMode === 'voice' && audioBlob) {
        mediaBase64 = await blobToBase64(audioBlob);
        mediaMimeType = audioMime || 'audio/webm';
      } else if (captureMode === 'photo' && imageFile) {
        mediaBase64 = await blobToBase64(imageFile);
        mediaMimeType = imageFile.type || 'image/jpeg';
      }

      const headers = await getAiAuthRequestHeaders({ 'Content-Type': 'application/json' });
      const res = await fetch('/api/ai/extract-crm', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          text: rawText.trim(),
          mediaBase64: mediaBase64 || undefined,
          mediaMimeType: mediaMimeType || undefined,
          stages: stageOptions.map((s) => s.stage),
          aiModel: getActiveAiSelection({ isDemoMode }),
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data?.error || 'Failed to extract CRM records.');
        return;
      }
      setExtracted(data as ExtractedPayload);
      if (audioUrlRef.current) {
        URL.revokeObjectURL(audioUrlRef.current);
        audioUrlRef.current = null;
      }
      if (imageUrlRef.current) {
        URL.revokeObjectURL(imageUrlRef.current);
        imageUrlRef.current = null;
      }
      setAudioBlob(null);
      setAudioUrl(null);
      setAudioLabel('');
      setImageFile(null);
      setImageUrl(null);
    } catch {
      setError('Network error reaching AI extraction service.');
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
        const existingCompany = companies.find(
          (c) => c.name.toLowerCase() === companyName.toLowerCase()
        );
        companyId = existingCompany
          ? existingCompany.id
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
              : 'AI Extracted',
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
        title:
          extracted.deal.title ||
          `${companyName || extracted.contact.firstName} Opportunity`,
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
        role="dialog"
        aria-label="AI Copilot"
        className="relative z-10 w-full max-w-2xl mx-4 bg-white dark:bg-[#0F1623] text-slate-900 dark:text-[#F8FAFC] border border-slate-200 dark:border-[#1E293B] rounded-2xl shadow-2xl studio-modal studio-animate-in overflow-hidden flex flex-col max-h-[90vh]"
      >
        <div className="shrink-0 px-5 sm:px-6 py-4 border-b border-slate-200 dark:border-[#1E293B] bg-white dark:bg-[#0F1623] flex items-center justify-between gap-4">
          <div className="flex items-center gap-2 min-w-0">
            <Sparkles className="w-4 h-4 text-[#2563EB] dark:text-[#3B82F6] shrink-0" />
            <h2 className="text-base font-semibold text-slate-900 dark:text-[#F8FAFC] font-display tracking-[-0.02em] truncate">
              AI Copilot &amp; CRM Capture
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close AI copilot"
            className="p-1.5 text-slate-400 hover:text-slate-900 dark:hover:text-[#F8FAFC] hover:bg-slate-100 dark:hover:bg-[#161F30] rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#2563EB] shrink-0 cursor-pointer studio-press"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {!extracted ? (
          <>
            {/* Sticky 4-Tab Copilot Mode Switcher */}
            <div className="shrink-0 px-5 sm:px-6 pt-3 pb-3 border-b border-slate-200/80 dark:border-[#1E293B] bg-white dark:bg-[#0F1623]">
              <div className="studio-segmented flex flex-wrap items-center gap-1 w-fit">
                {(
                  [
                    { id: 'chat', label: 'AI Chat', icon: MessageSquare },
                    { id: 'text', label: 'Text / Call Note', icon: FileText },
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
                      data-testid={`ai-tab-${tab.id}`}
                      onClick={() => {
                        setError(null);
                        setCaptureMode(tab.id);
                      }}
                      className={`px-3 py-1.5 text-xs font-medium rounded-[6px] inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer transition-colors studio-press ${
                        active
                          ? 'bg-white dark:bg-[#161F30] text-slate-900 dark:text-[#F8FAFC] shadow-xs'
                          : 'text-slate-600 dark:text-[#94A3B8] hover:text-slate-900 dark:hover:text-[#F8FAFC]'
                      }`}
                    >
                      <Icon className="w-3.5 h-3.5" />
                      <span>{tab.label}</span>
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="flex-1 min-h-0 overflow-y-auto p-5 sm:p-6 space-y-4 bg-white dark:bg-[#0F1623]">

              {captureMode === 'chat' && (
                <div className="space-y-3" data-testid="ai-chat-panel">
                  {/* Model Selector + Custom Model Trigger */}
                  <div className="p-3.5 bg-slate-50 dark:bg-[#161F30] border border-slate-200 dark:border-[#1E293B] rounded-xl space-y-2.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <label
                        htmlFor="ai-chat-model-select"
                        className="text-xs font-medium text-slate-700 dark:text-[#F8FAFC]"
                      >
                        Active Chat Model
                      </label>
                      <div className="flex items-center gap-2">
                        {!activeModel.isBuiltIn && (
                          <button
                            type="button"
                            data-testid="ai-delete-custom-model"
                            onClick={() => handleDeleteCustomModel(activeModel.id)}
                            className="px-2 py-1 text-xs font-medium text-[#DC2626] dark:text-[#FB7185] bg-red-50 dark:bg-[#4C0519]/60 border border-red-200 dark:border-[#FB7185]/40 hover:bg-red-100 dark:hover:bg-[#4C0519] rounded-md inline-flex items-center gap-1 whitespace-nowrap shrink-0 cursor-pointer studio-press"
                            title="Remove saved custom model"
                          >
                            <Trash2 className="w-3 h-3" />
                            <span>Remove</span>
                          </button>
                        )}
                        <button
                          type="button"
                          data-testid="ai-add-custom-model-toggle"
                          onClick={() => {
                            if (isDemoMode) {
                              onRequireAuth?.('BYOK AI Model Configuration');
                              return;
                            }
                            setModelFormError(null);
                            setShowAddModelForm((prev) => !prev);
                          }}
                          className="px-2.5 py-1 text-xs font-medium text-[#1D4ED8] dark:text-[#93C5FD] bg-blue-50 dark:bg-[#0F1623] border border-blue-200/80 dark:border-[#1E293B] hover:bg-blue-100 dark:hover:bg-[#161F30] rounded-md inline-flex items-center gap-1 whitespace-nowrap shrink-0 cursor-pointer studio-press"
                        >
                          <Plus className="w-3.5 h-3.5" />
                          <span>{showAddModelForm ? 'Cancel' : 'Add Custom Model'}</span>
                        </button>
                      </div>
                    </div>

                    <select
                      id="ai-chat-model-select"
                      data-testid="ai-chat-model-select"
                      value={activeModel.id}
                      onChange={(e) => handleSelectModel(e.target.value)}
                      className="w-full h-9 px-3 text-xs font-medium bg-white dark:bg-[#0F1623] text-slate-900 dark:text-[#F8FAFC] border border-slate-200 dark:border-[#1E293B] rounded-lg focus:outline-none focus:border-[#2563EB] dark:focus:border-[#3B82F6]"
                    >
                      <optgroup label="Built-in Gemini Models">
                        {BUILT_IN_AI_MODELS.map((m) => (
                          <option key={m.id} value={m.id}>
                            {m.label} — {m.modelId}
                          </option>
                        ))}
                      </optgroup>
                      {generalCustomModels.length > 0 && (
                        <optgroup label="Your Custom AI Models">
                          {generalCustomModels.map((m) => (
                            <option key={m.id} value={m.id}>
                              {m.label} ({m.provider === 'custom-api' ? 'Custom API' : 'Gemini'}) —{' '}
                              {m.modelId}
                            </option>
                          ))}
                        </optgroup>
                      )}
                    </select>

                    <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-600 dark:text-[#94A3B8]">
                      <span>
                        Provider:{' '}
                        <strong className="text-slate-800 dark:text-[#F8FAFC]">
                          {activeModel.provider === 'custom-api'
                            ? activeModel.endpointUrl || 'Server CUSTOM_AI_API_URL'
                            : 'Gemini (@google/genai)'}
                        </strong>
                      </span>
                      <label className="inline-flex items-center gap-1.5 cursor-pointer text-slate-700 dark:text-[#F8FAFC]">
                        <input
                          type="checkbox"
                          checked={includeCrmContext}
                          onChange={(e) => setIncludeCrmContext(e.target.checked)}
                          className="rounded border-slate-300 dark:border-[#1E293B] dark:bg-[#0F1623] text-[#2563EB] focus:ring-[#2563EB]"
                        />
                        <span>Include CRM summary context</span>
                      </label>
                    </div>

                    {showAddModelForm && (
                      <form
                        onSubmit={handleAddCustomModel}
                        data-testid="ai-custom-model-form"
                        className="pt-3 mt-1 border-t border-slate-200 dark:border-slate-700 space-y-2.5"
                      >
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                          <div>
                            <label className="block text-[11px] font-medium text-slate-700 dark:text-slate-300 mb-1">
                              Display Name
                            </label>
                            <input
                              type="text"
                              required
                              data-testid="custom-model-label-input"
                              value={newModelLabel}
                              onChange={(e) => setNewModelLabel(e.target.value)}
                              placeholder="e.g. Llama 3.3 70B"
                              className="w-full h-8 px-2.5 text-xs bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-400 border border-slate-200 dark:border-slate-700 rounded-md focus:outline-none focus:border-[#2563EB] dark:focus:border-blue-500"
                            />
                          </div>
                          <div>
                            <label className="block text-[11px] font-medium text-slate-700 dark:text-slate-300 mb-1">
                              Model ID
                            </label>
                            <input
                              type="text"
                              required
                              data-testid="custom-model-id-input"
                              value={newModelId}
                              onChange={(e) => setNewModelId(e.target.value)}
                              placeholder="e.g. llama-3.3-70b-versatile or gpt-4o-mini"
                              className="w-full h-8 px-2.5 text-xs font-mono bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-400 border border-slate-200 dark:border-slate-700 rounded-md focus:outline-none focus:border-[#2563EB] dark:focus:border-blue-500"
                            />
                          </div>
                        </div>

                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                          <div>
                            <label className="block text-[11px] font-medium text-slate-700 dark:text-slate-300 mb-1">
                              Provider Type
                            </label>
                            <select
                              data-testid="custom-model-provider-select"
                              value={newModelProvider}
                              onChange={(e) =>
                                setNewModelProvider(e.target.value as AiModelProvider)
                              }
                              className="w-full h-8 px-2.5 text-xs bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-700 rounded-md focus:outline-none focus:border-[#2563EB] dark:focus:border-blue-500"
                            >
                              <option value="custom-api">Custom OpenAI-Compatible API</option>
                              <option value="gemini">Gemini (@google/genai)</option>
                            </select>
                          </div>

                          <div>
                            <label className="block text-[11px] font-medium text-slate-700 dark:text-slate-300 mb-1">
                              Model Capability
                            </label>
                            <select
                              data-testid="custom-model-capability-select"
                              value={newModelCapability}
                              onChange={(e) =>
                                setNewModelCapability(e.target.value as AiModelCapability)
                              }
                              className="w-full h-8 px-2.5 text-xs bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-700 rounded-md focus:outline-none focus:border-[#2563EB] dark:focus:border-blue-500"
                            >
                              <option value="general">Chat, Paste, Photo &amp; Drafts</option>
                              <option value="speech">Speech-to-Text (Voice Memos)</option>
                            </select>
                          </div>
                        </div>

                        {newModelProvider === 'custom-api' && (
                          <div>
                            <label className="block text-[11px] font-medium text-slate-700 dark:text-slate-300 mb-1">
                              HTTPS Base URL (optional if set on server)
                            </label>
                            <input
                              type="url"
                              data-testid="custom-model-endpoint-input"
                              value={newModelEndpointUrl}
                              onChange={(e) => setNewModelEndpointUrl(e.target.value)}
                              placeholder="https://api.openai.com/v1"
                              className="w-full h-8 px-2.5 text-xs font-mono bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-400 border border-slate-200 dark:border-slate-700 rounded-md focus:outline-none focus:border-[#2563EB] dark:focus:border-blue-500"
                            />
                          </div>
                        )}

                        {newModelCapability === 'general' && (
                          <div>
                            <label className="block text-[11px] font-medium text-slate-700 dark:text-slate-300 mb-1">
                              Custom System Prompt (optional)
                            </label>
                            <input
                              type="text"
                              data-testid="custom-model-system-input"
                              value={newModelSystemPrompt}
                              onChange={(e) => setNewModelSystemPrompt(e.target.value)}
                              placeholder="e.g. Respond with concise sales bullet points"
                              className="w-full h-8 px-2.5 text-xs bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-400 border border-slate-200 dark:border-slate-700 rounded-md focus:outline-none focus:border-[#2563EB] dark:focus:border-blue-500"
                            />
                          </div>
                        )}

                        <p className="text-[11px] text-slate-500 dark:text-slate-400">
                          {newModelProvider === 'custom-api'
                            ? 'Uses your browser-RAM BYOK key (or optional server CUSTOM_AI_API_KEY).'
                            : 'Uses your Gemini BYOK API key entered in this session (stored in browser RAM only).'}
                        </p>

                        {modelFormError && (
                          <div className="p-2 bg-red-50 dark:bg-rose-950/60 border border-red-200 dark:border-rose-800 rounded-md text-xs text-red-700 dark:text-rose-200">
                            {modelFormError}
                          </div>
                        )}

                        <div className="flex justify-end gap-2">
                          <button
                            type="submit"
                            data-testid="save-custom-model-button"
                            className="px-3 py-1.5 text-xs font-medium text-white bg-[#2563EB] hover:bg-[#1D4ED8] rounded-md cursor-pointer studio-press"
                          >
                            Save &amp; Select Model
                          </button>
                        </div>
                      </form>
                    )}
                  </div>

                  {isDemoMode ? (
                    <div
                      data-testid="ai-copilot-demo-notice"
                      className="p-3 bg-blue-50/80 dark:bg-[#172554] border border-blue-200 dark:border-[#1E293B] rounded-lg text-xs text-blue-900 dark:text-[#93C5FD] flex flex-wrap items-center justify-between gap-2"
                    >
                      <span>
                        <strong className="text-blue-950 dark:text-[#F8FAFC]">Sample AI Demo Mode:</strong> Try starter prompts or paste sample notes to preview AI outputs in memory.
                      </span>
                      <button
                        type="button"
                        onClick={() => onRequireAuth?.('BYOK AI Copilot API Keys')}
                        className="font-semibold underline text-[#1D4ED8] dark:text-[#93C5FD] hover:text-blue-900 dark:hover:text-[#F8FAFC] cursor-pointer shrink-0"
                      >
                        Sign up to use your own API key
                      </button>
                    </div>
                  ) : aiDisabledByOptIn ? (
                    <div
                      data-testid="ai-copilot-disabled-notice"
                      className="p-3 bg-amber-50 dark:bg-[#451A03]/60 border border-amber-200 dark:border-[#FCD34D]/30 rounded-lg text-xs text-amber-950 dark:text-[#FCD34D] flex flex-wrap items-center justify-between gap-2"
                    >
                      <span>
                        <strong className="text-amber-950 dark:text-[#FCD34D]">AI Features Disabled:</strong> Opt in to BYOK AI &amp; CRM data sharing in Settings before sending prompts or CRM context to an AI provider.
                      </span>
                      {onOpenAiSettings && (
                        <button
                          type="button"
                          onClick={() => {
                            onClose();
                            onOpenAiSettings();
                          }}
                          className="font-semibold underline text-amber-900 dark:text-[#FCD34D] hover:text-amber-950 dark:hover:text-white cursor-pointer shrink-0"
                        >
                          Enable in Settings
                        </button>
                      )}
                    </div>
                  ) : (
                    effectiveAiLocked && (
                      <div data-testid="ai-copilot-byok-lock">
                        <ByokSessionKeyPanel
                          compact
                          providerLabel={
                            activeModel.provider === 'custom-api' ? 'Custom AI' : 'Gemini'
                          }
                        />
                      </div>
                    )
                  )}

                  {/* Chat Thread */}
                  <div className="border border-slate-200 dark:border-[#1E293B] rounded-xl bg-slate-50/50 dark:bg-[#090D16] min-h-[200px] p-3.5 space-y-3">
                    {chatMessages.length === 0 ? (
                      <div className="min-h-[172px] flex flex-col justify-center items-center text-center px-4 space-y-3">
                        <p className="text-xs text-slate-600 dark:text-[#94A3B8]">
                          Ask <strong className="text-slate-900 dark:text-[#F8FAFC]">{activeModel.label}</strong> about
                          your pipeline, outreach drafts, or objection handling.
                        </p>
                        <div className="flex flex-wrap justify-center gap-1.5">
                          {STARTER_PROMPTS.map((prompt) => (
                            <button
                              key={prompt}
                              type="button"
                              disabled={effectiveAiLocked}
                              onClick={() => void handleSendChat(prompt)}
                              className="px-2.5 py-1 text-[11px] font-medium text-slate-700 dark:text-[#F8FAFC] bg-slate-100 dark:bg-[#161F30] border border-slate-200 dark:border-[#1E293B] hover:bg-slate-200 dark:hover:bg-[#1E293B] disabled:opacity-50 rounded-md cursor-pointer studio-press"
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
                            className={`max-w-[85%] rounded-xl px-3.5 py-2.5 text-xs leading-relaxed whitespace-pre-wrap ${
                              msg.role === 'user'
                                ? 'bg-[#2563EB] dark:bg-[#3B82F6] text-white'
                                : 'bg-slate-100 dark:bg-[#161F30] border border-slate-200 dark:border-[#1E293B] text-slate-900 dark:text-[#F8FAFC]'
                            }`}
                          >
                            {msg.modelLabel && (
                              <span className="block text-[10px] font-mono text-slate-400 dark:text-[#94A3B8] mb-1">
                                {msg.modelLabel}
                              </span>
                            )}
                            {msg.content}
                          </div>
                        </div>
                      ))
                    )}
                    {chatLoading && (
                      <div className="flex justify-start">
                        <div className="px-3.5 py-2 bg-slate-100 dark:bg-[#161F30] border border-slate-200 dark:border-[#1E293B] rounded-xl text-xs text-slate-600 dark:text-[#94A3B8]">
                          Generating reply with {activeModel.modelId}...
                        </div>
                      </div>
                    )}
                    <div ref={chatEndRef} />
                  </div>
                </div>
              )}

              {captureMode === 'text' && (
                <div className="space-y-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <label className="text-xs font-medium text-slate-700 dark:text-slate-200">
                      Paste raw call notes, an email thread, or LinkedIn bio
                    </label>
                    <div className="flex items-center gap-2">
                      {SAMPLE_NOTES.map((sample) => (
                        <button
                          key={sample.label}
                          type="button"
                          onClick={() => setRawText(sample.text)}
                          className="px-2.5 py-1 text-xs font-medium text-[#1D4ED8] dark:text-blue-300 bg-blue-50 dark:bg-slate-800 border border-blue-200/80 dark:border-blue-700/70 hover:bg-blue-100 dark:hover:bg-slate-700 rounded-md whitespace-nowrap shrink-0 cursor-pointer studio-press"
                        >
                          Load: {sample.label}
                        </button>
                      ))}
                    </div>
                  </div>
                  <textarea
                    rows={6}
                    value={rawText}
                    onChange={(e) => setRawText(e.target.value)}
                    placeholder="Paste unstructured notes here — AI will automatically structure the Company, Contact, Deal, and Next Task..."
                    className="w-full p-3 text-sm studio-input"
                  />
                </div>
              )}

              {captureMode === 'voice' && (
                <div className="space-y-4">
                  <div className="p-4 studio-card-subtle space-y-3">
                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <div>
                        <p className="text-sm font-medium text-slate-900 dark:text-slate-100">
                          Record a quick recap after a call
                        </p>
                        <p className="text-xs text-slate-600 dark:text-slate-400 mt-0.5">
                          Speak contact details, deal value, and next step naturally — {activeSpeechModel.label} transcribes &amp; structures everything.
                        </p>
                      </div>
                      <span className="font-mono tabular-nums text-sm font-semibold text-slate-900 dark:text-slate-100">
                        {formatTimer(recordSeconds)}
                      </span>
                    </div>

                    <div className="flex flex-wrap items-center gap-2">
                      <label htmlFor="voice-stt-select" className="text-[11px] font-medium text-slate-600 dark:text-slate-300">
                        Speech-to-Text Model:
                      </label>
                      <select
                        id="voice-stt-select"
                        data-testid="ai-speech-model-select"
                        value={activeSpeechModel.id}
                        onChange={(e) => handleSelectSpeechModel(e.target.value)}
                        className="h-7 px-2 text-xs bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-700 rounded-md focus:outline-none focus:border-[#2563EB] dark:focus:border-blue-500"
                      >
                        {allSpeechModels.map((m) => (
                          <option key={m.id} value={m.id}>
                            {m.label} ({m.modelId})
                          </option>
                        ))}
                      </select>
                    </div>

                    <div className="flex flex-wrap items-center gap-2.5">
                      {!recording ? (
                        <button
                          type="button"
                          onClick={handleStartRecording}
                          className="h-9 px-3.5 text-xs font-medium text-white bg-[#2563EB] hover:bg-[#1D4ED8] rounded-lg inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer studio-press"
                        >
                          <Mic className="w-3.5 h-3.5" />
                          <span>{audioBlob ? 'Record Again' : 'Start Recording'}</span>
                        </button>
                      ) : (
                        <button
                          type="button"
                          onClick={handleStopRecording}
                          className="h-9 px-3.5 text-xs font-medium text-white bg-[#DC2626] hover:bg-red-700 rounded-lg inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer studio-press"
                        >
                          <Square className="w-3.5 h-3.5" />
                          <span>Stop Recording</span>
                        </button>
                      )}

                      <label className="h-9 px-3 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-700 rounded-lg inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer studio-press">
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

                    {audioUrl && (
                      <div className="pt-2 border-t border-slate-200 dark:border-slate-700 space-y-1.5">
                        <div className="flex items-center justify-between text-xs text-slate-600 dark:text-slate-400">
                          <span>Ready: {audioLabel}</span>
                          <button
                            type="button"
                            onClick={() => {
                              if (audioUrl) URL.revokeObjectURL(audioUrl);
                              setAudioBlob(null);
                              setAudioUrl(null);
                              setAudioLabel('');
                            }}
                            className="text-[#DC2626] dark:text-rose-400 hover:underline cursor-pointer"
                          >
                            Remove
                          </button>
                        </div>
                        <audio controls src={audioUrl} className="w-full h-9" />
                      </div>
                    )}
                  </div>

                  <div>
                    <label className="block text-xs font-medium text-slate-700 dark:text-slate-200 mb-1">
                      Optional extra context (e.g. spelling of a name or email)
                    </label>
                    <input
                      type="text"
                      value={rawText}
                      onChange={(e) => setRawText(e.target.value)}
                      placeholder="e.g. Company is Harbor Roasters, follow up next Tuesday"
                      className="w-full h-9 px-3 text-xs studio-input"
                    />
                  </div>
                </div>
              )}

              {captureMode === 'photo' && (
                <div className="space-y-4">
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
                    className={`p-5 border border-dashed rounded-xl text-center space-y-2 transition-colors ${
                      dragOver
                        ? 'border-[#2563EB] bg-blue-50/50 dark:bg-blue-950/40'
                        : 'border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/60'
                    }`}
                  >
                    {imageUrl && imageFile ? (
                      <div className="space-y-3">
                        <img
                          src={imageUrl}
                          alt="Uploaded card or screenshot preview"
                          className="max-h-48 mx-auto rounded-lg border border-slate-200 dark:border-slate-700 object-contain bg-white dark:bg-slate-900"
                        />
                        <div className="flex items-center justify-center gap-3 text-xs text-slate-600 dark:text-slate-400">
                          <span className="truncate max-w-xs">{imageFile.name}</span>
                          <button
                            type="button"
                            onClick={() => {
                              if (imageUrl) URL.revokeObjectURL(imageUrl);
                              setImageFile(null);
                              setImageUrl(null);
                            }}
                            className="text-[#DC2626] dark:text-rose-400 hover:underline cursor-pointer"
                          >
                            Remove
                          </button>
                        </div>
                      </div>
                    ) : (
                      <>
                        <Camera className="w-6 h-6 text-slate-400 dark:text-slate-400 mx-auto" />
                        <p className="text-sm font-medium text-slate-900 dark:text-slate-100">
                          Drop a business card photo, handwritten note, or chat screenshot
                        </p>
                        <p className="text-xs text-slate-600 dark:text-slate-400">
                          You can also paste any screenshot directly here with Ctrl+V / Cmd+V.
                        </p>
                        <div className="pt-1">
                          <label className="h-9 px-3.5 text-xs font-medium text-white bg-[#2563EB] hover:bg-[#1D4ED8] rounded-lg inline-flex items-center gap-1.5 cursor-pointer studio-press">
                            <Upload className="w-3.5 h-3.5" />
                            <span>Choose Image</span>
                            <input
                              type="file"
                              accept="image/*"
                              className="hidden"
                              onChange={(e) => handleImageSelected(e.target.files?.[0])}
                            />
                          </label>
                        </div>
                      </>
                    )}
                  </div>

                  <div>
                    <label className="block text-xs font-medium text-slate-700 dark:text-slate-200 mb-1">
                      Optional note about this photo
                    </label>
                    <input
                      type="text"
                      value={rawText}
                      onChange={(e) => setRawText(e.target.value)}
                      placeholder="e.g. Met at Austin trade show, wants $6k onboarding package"
                      className="w-full h-9 px-3 text-xs studio-input"
                    />
                  </div>
                </div>
              )}

              {captureMode !== 'chat' && (
                <>
                  {isDemoMode ? (
                    <div className="p-3 bg-blue-50/80 dark:bg-blue-950/50 border border-blue-200 dark:border-blue-800/80 rounded-lg text-xs text-blue-900 dark:text-blue-200 flex flex-wrap items-center justify-between gap-2">
                      <span>
                        <strong>Sample AI Demo Mode:</strong> Load a sample note above and preview AI CRM extraction in memory.
                      </span>
                      <button
                        type="button"
                        onClick={() => onRequireAuth?.('BYOK AI Copilot API Keys')}
                        className="font-semibold underline text-[#1D4ED8] dark:text-blue-300 hover:text-blue-900 dark:hover:text-blue-100 cursor-pointer shrink-0"
                      >
                        Sign up to use your own API key
                      </button>
                    </div>
                  ) : (
                    effectiveAiLocked && (
                      <ByokSessionKeyPanel
                        compact
                        providerLabel={
                          activeModel.provider === 'custom-api' ? 'Custom AI' : 'Gemini'
                        }
                      />
                    )
                  )}

                  {error && (
                    <div className="p-3 bg-red-50 dark:bg-rose-950/60 border border-red-200 dark:border-rose-800 rounded-lg text-xs text-red-700 dark:text-rose-200">
                      {error}
                    </div>
                  )}
                </>
              )}
            </div>

            {/* Sticky Copilot Footer */}
            {captureMode === 'chat' ? (
              <div className="shrink-0 px-5 sm:px-6 py-3.5 border-t border-slate-200 dark:border-[#1E293B] bg-slate-50 dark:bg-[#0F1623] space-y-2.5">
                {error && (
                  <div
                    data-testid="ai-chat-error"
                    className="p-2.5 bg-red-50 dark:bg-[#4C0519]/60 border border-red-200 dark:border-[#FB7185]/40 rounded-lg text-xs text-red-700 dark:text-[#FB7185]"
                  >
                    {error}
                  </div>
                )}
                <div className="flex items-end gap-2">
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
                    placeholder={`Message ${activeModel.label}...`}
                    className="flex-1 p-2.5 text-xs bg-white dark:bg-[#161F30] text-slate-900 dark:text-[#F8FAFC] placeholder:text-slate-400 dark:placeholder:text-[#94A3B8] border border-slate-200 dark:border-[#1E293B] rounded-lg focus:outline-none focus:border-[#2563EB] dark:focus:border-[#3B82F6] resize-none"
                  />
                  <button
                    type="button"
                    data-testid="ai-chat-send-button"
                    disabled={effectiveAiLocked || chatLoading || !chatInput.trim()}
                    onClick={() => void handleSendChat()}
                    className="h-10 px-4 text-xs font-semibold text-white bg-[#2563EB] hover:bg-[#1D4ED8] disabled:opacity-50 rounded-lg inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer studio-press"
                  >
                    {effectiveAiLocked ? <Lock className="w-3.5 h-3.5" /> : <Send className="w-3.5 h-3.5" />}
                    <span>{effectiveAiLocked ? 'BYOK Locked' : 'Send'}</span>
                  </button>
                </div>
              </div>
            ) : (
              <div className="shrink-0 px-5 sm:px-6 py-4 border-t border-slate-200 dark:border-[#1E293B] bg-slate-50 dark:bg-[#0F1623] flex flex-wrap items-center justify-between gap-3">
                <span className="text-[11px] text-slate-600 dark:text-[#94A3B8] truncate">
                  Extraction model: <strong className="text-slate-900 dark:text-[#F8FAFC]">{activeModel.label}</strong> ({activeModel.modelId})
                </span>
                <div className="flex justify-end gap-2.5 ml-auto">
                  <button
                    type="button"
                    onClick={onClose}
                    className="h-9 px-4 text-xs font-medium text-slate-700 dark:text-[#F8FAFC] bg-white dark:bg-[#161F30] border border-slate-200 dark:border-[#1E293B] hover:bg-slate-100 dark:hover:bg-[#1E293B] rounded-lg whitespace-nowrap shrink-0 cursor-pointer studio-press"
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    disabled={effectiveAiLocked || extracting || !canExtract}
                    onClick={handleExtract}
                    className="h-9 px-4 text-xs font-semibold text-white bg-[#2563EB] hover:bg-[#1D4ED8] disabled:opacity-50 rounded-lg inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer studio-press"
                  >
                    {effectiveAiLocked ? <Lock className="w-3.5 h-3.5" /> : <Sparkles className="w-3.5 h-3.5" />}
                    <span>
                      {effectiveAiLocked
                        ? 'AI Locked (BYOK Required)'
                        : extracting
                          ? 'Extracting CRM Records...'
                          : 'Extract CRM Records'}
                    </span>
                  </button>
                </div>
              </div>
            )}
          </>
        ) : (
          <form onSubmit={handleCreateRecords} className="flex-1 min-h-0 flex flex-col overflow-hidden">
            <div className="flex-1 min-h-0 overflow-y-auto p-5 sm:p-6 space-y-4">
              <div className="p-3 bg-blue-50/80 dark:bg-blue-950/50 border border-blue-200 dark:border-blue-800/80 rounded-lg text-xs text-blue-900 dark:text-blue-200">
                <span className="font-semibold block mb-0.5">AI Summary</span>
                {extracted.summary}
              </div>

              {error && (
                <div className="p-3 bg-red-50 dark:bg-rose-950/60 border border-red-200 dark:border-rose-800 rounded-lg text-xs text-red-700 dark:text-rose-200">
                  {error}
                </div>
              )}

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div className="p-3 studio-card space-y-2">
                  <span className="text-xs font-semibold text-slate-700 dark:text-slate-200 block">Contact</span>
                  <div className="grid grid-cols-2 gap-2">
                    <input
                      type="text"
                      required
                      value={extracted.contact.firstName}
                      onChange={(e) =>
                        setExtracted({
                          ...extracted,
                          contact: { ...extracted.contact, firstName: e.target.value },
                        })
                      }
                      className="h-8 px-2 text-xs studio-input"
                      placeholder="First Name"
                    />
                    <input
                      type="text"
                      required
                      value={extracted.contact.lastName}
                      onChange={(e) =>
                        setExtracted({
                          ...extracted,
                          contact: { ...extracted.contact, lastName: e.target.value },
                        })
                      }
                      className="h-8 px-2 text-xs studio-input"
                      placeholder="Last Name"
                    />
                  </div>
                  <input
                    type="email"
                    required
                    value={extracted.contact.email}
                    onChange={(e) =>
                      setExtracted({
                        ...extracted,
                        contact: { ...extracted.contact, email: e.target.value },
                      })
                    }
                    className="w-full h-8 px-2 text-xs studio-input"
                    placeholder="Email"
                  />
                  <div className="grid grid-cols-2 gap-2">
                    <input
                      type="text"
                      value={extracted.contact.phone}
                      onChange={(e) =>
                        setExtracted({
                          ...extracted,
                          contact: { ...extracted.contact, phone: e.target.value },
                        })
                      }
                      className="h-8 px-2 text-xs studio-input"
                      placeholder="Phone"
                    />
                    <input
                      type="text"
                      value={extracted.contact.jobTitle}
                      onChange={(e) =>
                        setExtracted({
                          ...extracted,
                          contact: { ...extracted.contact, jobTitle: e.target.value },
                        })
                      }
                      className="h-8 px-2 text-xs studio-input"
                      placeholder="Job Title"
                    />
                  </div>
                </div>

                <div className="p-3 studio-card space-y-2">
                  <span className="text-xs font-semibold text-slate-700 dark:text-slate-200 block">Company</span>
                  <input
                    type="text"
                    value={extracted.company.name}
                    onChange={(e) =>
                      setExtracted({
                        ...extracted,
                        company: { ...extracted.company, name: e.target.value },
                      })
                    }
                    className="w-full h-8 px-2 text-xs studio-input"
                    placeholder="Company Name"
                  />
                  <input
                    type="text"
                    value={extracted.company.domain}
                    onChange={(e) =>
                      setExtracted({
                        ...extracted,
                        company: { ...extracted.company, domain: e.target.value },
                      })
                    }
                    className="w-full h-8 px-2 text-xs studio-input"
                    placeholder="Domain"
                  />
                  <div className="grid grid-cols-2 gap-2">
                    <input
                      type="text"
                      value={extracted.company.industry}
                      onChange={(e) =>
                        setExtracted({
                          ...extracted,
                          company: { ...extracted.company, industry: e.target.value },
                        })
                      }
                      className="h-8 px-2 text-xs studio-input"
                      placeholder="Industry"
                    />
                    <input
                      type="text"
                      value={extracted.company.city}
                      onChange={(e) =>
                        setExtracted({
                          ...extracted,
                          company: { ...extracted.company, city: e.target.value },
                        })
                      }
                      className="h-8 px-2 text-xs studio-input"
                      placeholder="City"
                    />
                  </div>
                </div>
              </div>

              <div className="p-3 studio-card space-y-2">
                <span className="text-xs font-semibold text-slate-700 dark:text-slate-200 block">
                  Deal &amp; Follow-Up Task
                </span>
                <div className="grid grid-cols-1 sm:grid-cols-4 gap-2">
                  <input
                    type="text"
                    required
                    value={extracted.deal.title}
                    onChange={(e) =>
                      setExtracted({
                        ...extracted,
                        deal: { ...extracted.deal, title: e.target.value },
                      })
                    }
                    className="sm:col-span-2 h-8 px-2 text-xs studio-input"
                    placeholder="Deal Title"
                  />
                  <input
                    type="number"
                    min={0}
                    value={extracted.deal.value}
                    onChange={(e) =>
                      setExtracted({
                        ...extracted,
                        deal: { ...extracted.deal, value: Number(e.target.value) || 0 },
                      })
                    }
                    className="h-8 px-2 text-xs font-mono tabular-nums studio-input"
                  />
                  <select
                    value={selectedPipelineId}
                    onChange={(e) => setSelectedPipelineId(e.target.value)}
                    className="h-8 px-2 text-xs studio-input"
                  >
                    {pipelines.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  <select
                    value={extracted.deal.stage}
                    onChange={(e) =>
                      setExtracted({
                        ...extracted,
                        deal: { ...extracted.deal, stage: e.target.value },
                      })
                    }
                    className="h-8 px-2 text-xs studio-input"
                  >
                    {stageOptions.map((s) => (
                      <option key={s.id} value={s.stage}>
                        Stage: {s.stage}
                      </option>
                    ))}
                  </select>
                  <input
                    type="text"
                    value={extracted.task.subject}
                    onChange={(e) =>
                      setExtracted({
                        ...extracted,
                        task: { ...extracted.task, subject: e.target.value },
                      })
                    }
                    className="h-8 px-2 text-xs studio-input"
                    placeholder="Follow-up task subject"
                  />
                </div>
              </div>
            </div>

            <div className="shrink-0 px-5 sm:px-6 py-4 border-t border-slate-200 dark:border-[#1E293B] bg-slate-50 dark:bg-[#0F1623] flex items-center justify-between gap-3">
              <button
                type="button"
                onClick={() => setExtracted(null)}
                className="h-9 px-3.5 text-xs font-medium text-slate-700 dark:text-[#F8FAFC] bg-white dark:bg-[#161F30] border border-slate-200 dark:border-[#1E293B] hover:bg-slate-100 dark:hover:bg-[#1E293B] rounded-lg whitespace-nowrap shrink-0 cursor-pointer studio-press"
              >
                Back to Capture
              </button>
              <button
                type="submit"
                disabled={importing}
                className="h-9 px-4 text-xs font-semibold text-white bg-[#2563EB] hover:bg-[#1D4ED8] disabled:opacity-50 rounded-lg whitespace-nowrap shrink-0 cursor-pointer studio-press"
              >
                {importing ? 'Saving All Records...' : 'Create Linked Records in 1 Click'}
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
};
