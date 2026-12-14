import React, { useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  Check,
  Copy,
  Eye,
  EyeOff,
  KeyRound,
  Lock,
  Pencil,
  Play,
  Plus,
  Send,
  Trash2,
  Webhook,
  Zap,
} from 'lucide-react';
import { CrmActions } from '../hooks/useCrmData';
import {
  AutomationActionType,
  AutomationRule,
  AutomationTrigger,
  Campaign,
  OutboundWebhookConfig,
  PipelineDefinition,
  StaleDealItem,
  WEBHOOK_EVENT_TYPES,
  WebhookDeliveryLog,
  WebhookEventType,
} from '../types/crm';

interface AutomationsViewProps {
  automations: AutomationRule[];
  pipelines: PipelineDefinition[];
  campaigns: Campaign[];
  actions: CrmActions;
  isCompanyAdmin?: boolean;
  webhooks?: OutboundWebhookConfig[];
  webhookLogs?: WebhookDeliveryLog[];
  staleDeals?: StaleDealItem[];
}

const TRIGGER_LABELS: Record<AutomationTrigger, string> = {
  deal_stage_changed: 'Deal Stage Changes',
  lead_form_submitted: 'Inbound Lead Form Submitted',
  quote_paid: 'Invoice Marked Paid',
  quote_accepted: 'Quote Accepted',
  deal_won: 'Deal Won',
  contact_created: 'New Contact Created',
};

const ACTION_LABELS: Record<AutomationActionType, string> = {
  create_task: 'Create Follow-Up Task',
  send_template: 'Log & Apply Outreach Template',
  bump_lead_score: 'Boost Contact Lead Score',
  create_invoice: 'Auto-Draft Invoice',
  mark_deal_won: 'Move Deal to Closed Won',
};

const WEBHOOK_EVENT_LABELS: Record<WebhookEventType, string> = {
  'contact.created': 'contact.created',
  'deal.stage_changed': 'deal.stage_changed',
  'deal.won': 'deal.won',
  'quote.created': 'quote.created',
};

function formatTimestamp(d?: Date | string | null): string {
  if (!d) return 'Never';
  const dt = d instanceof Date ? d : new Date(d);
  if (Number.isNaN(dt.getTime())) return 'Never';
  return dt.toLocaleString('en-US', {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function generateRandomHmacSecret(): string {
  const bytes = new Uint8Array(24);
  if (typeof crypto !== 'undefined' && crypto.getRandomValues) {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i++) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  return `whsec_${Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')}`;
}

export const AutomationsView: React.FC<AutomationsViewProps> = ({
  automations,
  pipelines,
  campaigns,
  actions,
  isCompanyAdmin = false,
  webhooks = [],
  webhookLogs = [],
  staleDeals = [],
}) => {
  const [name, setName] = useState('');
  const [trigger, setTrigger] = useState<AutomationTrigger>('deal_stage_changed');
  const [triggerValue, setTriggerValue] = useState('Proposal');
  const [actionType, setActionType] = useState<AutomationActionType>('create_task');
  const [actionParam, setActionParam] = useState('Follow up on proposal in 48 hours');
  const [creating, setCreating] = useState(false);
  const [testNotice, setTestNotice] = useState<string | null>(null);

  // Stale Deal Sweep state
  const [sweeping, setSweeping] = useState(false);
  const [sweepNotice, setSweepNotice] = useState<string | null>(null);

  // Outbound Webhook Form state
  const [editingWebhookId, setEditingWebhookId] = useState<string | null>(null);
  const [whName, setWhName] = useState('');
  const [whUrl, setWhUrl] = useState('');
  const [whEvents, setWhEvents] = useState<WebhookEventType[]>([
    'contact.created',
    'deal.won',
  ]);
  const [whSecret, setWhSecret] = useState('');
  const [showWhSecret, setShowWhSecret] = useState(false);
  const [copiedSecret, setCopiedSecret] = useState(false);
  const [whEnabled, setWhEnabled] = useState(true);
  const [savingWebhook, setSavingWebhook] = useState(false);
  const [whError, setWhError] = useState<string | null>(null);
  const [whNotice, setWhNotice] = useState<string | null>(null);
  const [testingWebhookId, setTestingWebhookId] = useState<string | null>(null);

  const allStageNames = Array.from(
    new Set(pipelines.flatMap((p) => p.stages.map((s) => s.stage)))
  );

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim()) return;
    setCreating(true);
    try {
      await actions.createAutomation({
        name: name.trim(),
        enabled: true,
        trigger,
        triggerValue: trigger === 'deal_stage_changed' ? triggerValue || 'Any' : 'Any',
        actionType,
        actionParam:
          actionType === 'mark_deal_won'
            ? actionParam.trim() || 'Won'
            : actionParam.trim(),
        runCount: 0,
      });
      setName('');
    } finally {
      setCreating(false);
    }
  };

  const handleTriggerChange = (next: AutomationTrigger) => {
    setTrigger(next);
    if (next === 'deal_stage_changed') {
      setTriggerValue(allStageNames[2] || allStageNames[0] || 'Proposal');
    } else {
      setTriggerValue('Any');
    }
  };

  const handleActionTypeChange = (next: AutomationActionType) => {
    setActionType(next);
    if (next === 'create_task') setActionParam('Follow up with client within 24 hours');
    else if (next === 'bump_lead_score') setActionParam('15');
    else if (next === 'send_template') setActionParam(campaigns[0]?.name || 'Post-Demo Follow Up');
    else if (next === 'mark_deal_won') setActionParam('Won');
    else setActionParam('Standard Retainer Invoice');
  };

  const handleTest = async (rule: AutomationRule) => {
    await actions.runAutomationTest(rule.id);
    setTestNotice(`Executed test run for "${rule.name}". Check Tasks or Contacts to see result.`);
    setTimeout(() => setTestNotice(null), 4000);
  };

  const handleStaleSweep = async () => {
    setSweeping(true);
    try {
      const createdCount = await actions.runStaleDealSweep();
      setSweepNotice(
        createdCount > 0
          ? `Created ${createdCount} follow-up ${createdCount === 1 ? 'task' : 'tasks'} for inactive deals.`
          : 'All stale deals already have active follow-up tasks scheduled.'
      );
      setTimeout(() => setSweepNotice(null), 5000);
    } finally {
      setSweeping(false);
    }
  };

  const resetWebhookForm = () => {
    setEditingWebhookId(null);
    setWhName('');
    setWhUrl('');
    setWhEvents(['contact.created', 'deal.won']);
    setWhSecret('');
    setShowWhSecret(false);
    setWhEnabled(true);
    setWhError(null);
  };

  const handleStartEditWebhook = (wh: OutboundWebhookConfig) => {
    setEditingWebhookId(wh.id);
    setWhName(wh.name);
    setWhUrl(wh.url);
    setWhEvents(wh.events.length > 0 ? wh.events : ['contact.created']);
    setWhSecret(wh.signingSecret || '');
    setShowWhSecret(false);
    setWhEnabled(wh.enabled);
    setWhError(null);
  };

  const toggleWebhookEvent = (ev: WebhookEventType) => {
    setWhEvents((prev) =>
      prev.includes(ev) ? prev.filter((item) => item !== ev) : [...prev, ev]
    );
  };

  const handleSaveWebhook = async (e: React.FormEvent) => {
    e.preventDefault();
    setWhError(null);
    if (!whName.trim()) {
      setWhError('Please enter a webhook name.');
      return;
    }
    try {
      const parsed = new URL(whUrl.trim());
      if (parsed.protocol !== 'https:') {
        setWhError('Webhook URL must use HTTPS (https://).');
        return;
      }
      if (parsed.username || parsed.password) {
        setWhError('Webhook URL cannot include embedded credentials.');
        return;
      }
    } catch {
      setWhError('Please enter a valid HTTPS webhook URL.');
      return;
    }
    if (whEvents.length === 0) {
      setWhError('Select at least one CRM event trigger.');
      return;
    }

    setSavingWebhook(true);
    try {
      await actions.saveOutboundWebhook({
        ...(editingWebhookId ? { id: editingWebhookId } : {}),
        name: whName.trim(),
        url: whUrl.trim(),
        enabled: whEnabled,
        events: whEvents,
        signingSecret: whSecret.trim() || undefined,
      });
      setWhNotice(
        editingWebhookId ? 'Updated outbound webhook.' : 'Saved outbound webhook endpoint.'
      );
      setTimeout(() => setWhNotice(null), 3500);
      resetWebhookForm();
    } catch (err) {
      setWhError(err instanceof Error ? err.message : 'Unable to save webhook.');
    } finally {
      setSavingWebhook(false);
    }
  };

  const handleTestWebhook = async (webhookId: string) => {
    setTestingWebhookId(webhookId);
    setWhError(null);
    try {
      const log = await actions.testOutboundWebhook(webhookId);
      setWhNotice(
        log.ok
          ? `Test webhook delivered (${log.statusCode} in ${log.latencyMs} ms).`
          : `Test webhook returned HTTP ${log.statusCode}: ${log.responsePreview || 'Failed'}`
      );
      setTimeout(() => setWhNotice(null), 5000);
    } catch (err) {
      setWhError(err instanceof Error ? err.message : 'Unable to send test webhook.');
    } finally {
      setTestingWebhookId(null);
    }
  };

  return (
    <div className="space-y-6 w-full max-w-5xl">
      {/* Smart Stale-Deal Sweep Banner */}
      {(staleDeals.length > 0 || sweepNotice) && (
        <div
          data-testid="automations-stale-deal-banner"
          className={`rounded-xl border p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3 ${
            staleDeals.length > 0
              ? 'bg-amber-50/90 border-amber-200 text-amber-950'
              : 'bg-emerald-50 border-emerald-200 text-emerald-900'
          }`}
        >
          <div className="flex items-start gap-2.5 min-w-0">
            <AlertTriangle
              className={`w-4 h-4 mt-0.5 shrink-0 ${
                staleDeals.length > 0 ? 'text-amber-600' : 'text-emerald-600'
              }`}
            />
            <div className="min-w-0">
              <p className="text-xs font-semibold">
                {staleDeals.length > 0
                  ? `${staleDeals.length} open ${staleDeals.length === 1 ? 'deal has' : 'deals have'} been inactive for 5+ days`
                  : 'Stale-Deal Sweep Complete'}
              </p>
              <p className="text-xs opacity-85 mt-0.5 truncate">
                {sweepNotice ||
                  staleDeals
                    .slice(0, 3)
                    .map((s) => `${s.deal.title} (${s.daysInactive}d)`)
                    .join(' · ')}
              </p>
            </div>
          </div>

          {staleDeals.length > 0 && (
            <button
              type="button"
              data-testid="automations-stale-sweep-btn"
              disabled={sweeping}
              onClick={() => void handleStaleSweep()}
              className="px-3.5 py-1.5 text-xs font-semibold text-white bg-amber-600 hover:bg-amber-700 disabled:opacity-60 rounded-lg whitespace-nowrap shrink-0 cursor-pointer"
            >
              {sweeping ? 'Creating Tasks...' : 'Auto-Create Follow-Up Tasks'}
            </button>
          )}
        </div>
      )}

      {/* Header Summary */}
      <div className="bg-white border border-slate-200/80 shadow-xs rounded-xl p-5 sm:p-6 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div className="min-w-0">
          <h2 className="text-base font-semibold text-slate-900 font-display flex items-center gap-2">
            <Zap className="w-4 h-4 text-blue-600 shrink-0" />
            <span>Workflow Rules &amp; Outbound Automations</span>
          </h2>
          <p className="text-xs text-slate-500 mt-1">
            Deterministic triggers run automatically when contacts arrive, quotes are accepted, or deals move to Won.
          </p>
        </div>
        <div className="text-left sm:text-right font-mono tabular-nums shrink-0">
          <span className="text-xl font-bold text-slate-900">
            {automations.filter((a) => a.enabled).length}
          </span>
          <span className="text-xs text-slate-500 block">active rules</span>
        </div>
      </div>

      {/* Visual If -> Then Builder */}
      <form
        onSubmit={handleCreate}
        className="bg-white border border-slate-200/80 shadow-xs rounded-xl p-5 sm:p-6 space-y-4"
      >
        <div>
          <h3 className="text-sm font-semibold text-slate-900 font-display">
            Build New Automation Rule (If This → Then That)
          </h3>
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-12 gap-3 items-end">
          <div className="lg:col-span-12">
            <label className="block text-xs font-medium text-slate-700 mb-1">Rule Name *</label>
            <input
              type="text"
              required
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="e.g. Deal Won → Create Client Onboarding Task"
              className="w-full h-9 px-3 text-sm border border-slate-200 rounded-lg focus:outline-none focus:border-blue-600"
            />
          </div>

          <div className="lg:col-span-5 bg-slate-50 border border-slate-200 rounded-lg p-3 space-y-2">
            <span className="text-xs font-semibold text-slate-700 block">IF THIS HAPPENS</span>
            <select
              value={trigger}
              onChange={(e) => handleTriggerChange(e.target.value as AutomationTrigger)}
              className="w-full h-9 px-2.5 text-sm bg-white border border-slate-200 rounded-md"
            >
              {(Object.keys(TRIGGER_LABELS) as AutomationTrigger[]).map((t) => (
                <option key={t} value={t}>
                  {TRIGGER_LABELS[t]}
                </option>
              ))}
            </select>
            {trigger === 'deal_stage_changed' ? (
              <select
                value={triggerValue}
                onChange={(e) => setTriggerValue(e.target.value)}
                className="w-full h-8 px-2.5 text-xs bg-white border border-slate-200 rounded-md"
              >
                <option value="Any">Any stage change</option>
                {allStageNames.map((st) => (
                  <option key={st} value={st}>
                    Stage becomes: {st}
                  </option>
                ))}
              </select>
            ) : (
              <p className="text-xs text-slate-500">Triggers immediately on every event</p>
            )}
          </div>

          <div className="hidden lg:flex lg:col-span-1 justify-center items-center pb-6 text-slate-400">
            <ArrowRight className="w-5 h-5" />
          </div>

          <div className="lg:col-span-6 bg-slate-50 border border-slate-200 rounded-lg p-3 space-y-2">
            <span className="text-xs font-semibold text-blue-700 block">THEN DO THIS</span>
            <select
              value={actionType}
              onChange={(e) => handleActionTypeChange(e.target.value as AutomationActionType)}
              className="w-full h-9 px-2.5 text-sm bg-white border border-slate-200 rounded-md"
            >
              {(Object.keys(ACTION_LABELS) as AutomationActionType[]).map((a) => (
                <option key={a} value={a}>
                  {ACTION_LABELS[a]}
                </option>
              ))}
            </select>

            {actionType === 'send_template' && campaigns.length > 0 ? (
              <select
                value={actionParam}
                onChange={(e) => setActionParam(e.target.value)}
                className="w-full h-8 px-2.5 text-xs bg-white border border-slate-200 rounded-md"
              >
                {campaigns.map((c) => (
                  <option key={c.id} value={c.name}>
                    Template: {c.name}
                  </option>
                ))}
              </select>
            ) : (
              <input
                type={actionType === 'bump_lead_score' ? 'number' : 'text'}
                value={actionParam}
                onChange={(e) => setActionParam(e.target.value)}
                placeholder={
                  actionType === 'bump_lead_score'
                    ? 'Score points (e.g. 15)'
                    : actionType === 'mark_deal_won'
                      ? 'Target Won stage name (e.g. Won)'
                      : 'Task subject or invoice title...'
                }
                className="w-full h-8 px-2.5 text-xs bg-white border border-slate-200 rounded-md"
              />
            )}
          </div>
        </div>

        <div className="flex justify-end">
          <button
            type="submit"
            disabled={creating || !name.trim()}
            className="h-9 px-4 bg-blue-600 hover:bg-blue-700 disabled:opacity-50 text-white text-xs font-medium rounded-lg inline-flex items-center gap-1.5 cursor-pointer"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>Create Live Rule</span>
          </button>
        </div>
      </form>

      {testNotice && (
        <div className="p-3 bg-emerald-50 border border-emerald-200 rounded-lg text-xs font-medium text-emerald-800">
          {testNotice}
        </div>
      )}

      {/* Existing Rules List */}
      <div className="space-y-3">
        {automations.length === 0 ? (
          <div className="bg-white border border-slate-200/80 shadow-xs rounded-xl p-10 text-center text-sm text-slate-500">
            No workflow rules created yet. Build your first trigger above.
          </div>
        ) : (
          automations.map((rule) => (
            <div
              key={rule.id}
              className="bg-white border border-slate-200/80 shadow-xs hover:border-slate-300 transition-colors rounded-xl p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4"
            >
              <div className="min-w-0 space-y-1.5">
                <div className="flex flex-wrap items-center gap-2">
                  <p className="text-sm font-semibold text-slate-900">{rule.name}</p>
                  <span
                    className={`text-xs font-medium ${
                      rule.enabled ? 'text-emerald-700' : 'text-slate-400'
                    }`}
                  >
                    · {rule.enabled ? 'Active' : 'Paused'}
                  </span>
                </div>
                <div className="flex flex-wrap items-center gap-2 text-xs text-slate-600">
                  <span className="px-2 py-0.5 bg-slate-100 rounded border border-slate-200">
                    If {TRIGGER_LABELS[rule.trigger] || rule.trigger}
                    {rule.trigger === 'deal_stage_changed' ? ` = "${rule.triggerValue}"` : ''}
                  </span>
                  <ArrowRight className="w-3.5 h-3.5 text-slate-400" />
                  <span className="px-2 py-0.5 bg-blue-50 text-blue-800 rounded border border-blue-200">
                    {ACTION_LABELS[rule.actionType] || rule.actionType}
                    {rule.actionParam ? `: ${rule.actionParam}` : ''}
                  </span>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2.5 shrink-0">
                <div className="text-right font-mono tabular-nums mr-1">
                  <span className="text-xs font-semibold text-slate-700 block">
                    {rule.runCount} runs
                  </span>
                  <span className="text-[11px] text-slate-400 block">
                    Last: {formatTimestamp(rule.lastRunAt)}
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => handleTest(rule)}
                  className="px-2.5 py-1.5 text-xs font-medium text-slate-700 border border-slate-200 hover:bg-slate-50 rounded-lg inline-flex items-center gap-1 cursor-pointer"
                >
                  <Play className="w-3 h-3" />
                  <span>Test Run</span>
                </button>
                <button
                  type="button"
                  onClick={() => actions.toggleAutomation(rule.id)}
                  className={`px-2.5 py-1.5 text-xs font-medium border rounded-lg cursor-pointer ${
                    rule.enabled
                      ? 'text-slate-700 border-slate-200 hover:bg-slate-50'
                      : 'text-emerald-700 border-emerald-200 bg-emerald-50 hover:bg-emerald-100'
                  }`}
                >
                  {rule.enabled ? 'Pause' : 'Enable'}
                </button>
                <button
                  type="button"
                  onClick={() => actions.deleteAutomation(rule.id)}
                  aria-label={`Delete ${rule.name}`}
                  className="p-1.5 text-slate-400 hover:text-red-600 rounded-lg cursor-pointer"
                >
                  <Trash2 className="w-4 h-4" />
                </button>
              </div>
            </div>
          ))
        )}
      </div>

      {/* Outbound Webhooks (n8n / Zapier / Make / Slack) */}
      <div className="bg-white border border-slate-200/80 shadow-xs rounded-xl p-5 sm:p-6 space-y-5">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 pb-4 border-b border-slate-200">
          <div>
            <h3 className="text-base font-semibold text-slate-900 font-display flex items-center gap-2">
              <Webhook className="w-4 h-4 text-blue-600 shrink-0" />
              <span>Outbound Webhooks (n8n / Zapier / Make / Slack)</span>
            </h3>
            <p className="text-xs text-slate-500 mt-0.5">
              Dispatch SSRF-protected JSON POST payloads on CRM events with optional HMAC-SHA256 verification headers.
            </p>
          </div>
          <span className="text-xs font-mono tabular-nums text-slate-500 shrink-0">
            {webhooks.filter((w) => w.enabled).length} enabled
          </span>
        </div>

        {!isCompanyAdmin ? (
          <div className="p-4 bg-slate-50 border border-slate-200 rounded-xl flex items-start gap-2.5 text-xs text-slate-600">
            <Lock className="w-4 h-4 text-slate-400 mt-0.5 shrink-0" />
            <div>
              <p className="font-semibold text-slate-800">Company Admin Access Required</p>
              <p className="mt-0.5">
                Outbound webhook URLs and HMAC signing secrets can only be configured or triggered by a Company Admin.
              </p>
            </div>
          </div>
        ) : (
          <>
            <form
              onSubmit={handleSaveWebhook}
              className="p-4 bg-slate-50 border border-slate-200 rounded-xl space-y-3.5"
            >
              <div className="flex items-center justify-between">
                <h4 className="text-xs font-semibold text-slate-900">
                  {editingWebhookId ? 'Edit Webhook Endpoint' : 'Add Outbound Webhook Endpoint'}
                </h4>
                {editingWebhookId && (
                  <button
                    type="button"
                    onClick={resetWebhookForm}
                    className="text-xs text-slate-500 hover:text-slate-800 cursor-pointer"
                  >
                    Cancel Edit
                  </button>
                )}
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-[11px] font-medium text-slate-700 mb-1">
                    Endpoint Label *
                  </label>
                  <input
                    type="text"
                    required
                    value={whName}
                    onChange={(e) => setWhName(e.target.value)}
                    placeholder="e.g. n8n Deal Won Router"
                    className="w-full h-9 px-3 text-xs bg-white border border-slate-200 rounded-lg"
                  />
                </div>
                <div>
                  <label className="block text-[11px] font-medium text-slate-700 mb-1">
                    Destination HTTPS URL *
                  </label>
                  <input
                    type="url"
                    required
                    value={whUrl}
                    onChange={(e) => setWhUrl(e.target.value)}
                    placeholder="https://hooks.zapier.com/hooks/catch/..."
                    className="w-full h-9 px-3 text-xs font-mono bg-white border border-slate-200 rounded-lg"
                  />
                </div>
              </div>

              <div>
                <span className="block text-[11px] font-medium text-slate-700 mb-1.5">
                  Subscribed Events
                </span>
                <div className="flex flex-wrap gap-2">
                  {WEBHOOK_EVENT_TYPES.map((ev) => {
                    const checked = whEvents.includes(ev);
                    return (
                      <label
                        key={ev}
                        className={`px-2.5 py-1.5 text-xs font-mono rounded-lg border inline-flex items-center gap-1.5 cursor-pointer ${
                          checked
                            ? 'bg-blue-50 border-blue-300 text-blue-800 font-medium'
                            : 'bg-white border-slate-200 text-slate-600'
                        }`}
                      >
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => toggleWebhookEvent(ev)}
                          className="rounded border-slate-300"
                        />
                        <span>{WEBHOOK_EVENT_LABELS[ev]}</span>
                      </label>
                    );
                  })}
                </div>
              </div>

              <div>
                <div className="flex items-center justify-between gap-2 mb-1">
                  <label className="text-[11px] font-medium text-slate-700 inline-flex items-center gap-1">
                    <KeyRound className="w-3 h-3 text-slate-500" />
                    <span>Optional HMAC-SHA256 Signing Secret (X-Veylo-Signature)</span>
                  </label>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => {
                        setWhSecret(generateRandomHmacSecret());
                        setShowWhSecret(true);
                      }}
                      className="text-[11px] font-medium text-blue-600 hover:underline cursor-pointer"
                    >
                      Generate Secret
                    </button>
                    {whSecret && (
                      <button
                        type="button"
                        onClick={() => {
                          navigator.clipboard?.writeText(whSecret);
                          setCopiedSecret(true);
                          setTimeout(() => setCopiedSecret(false), 1800);
                        }}
                        className="text-[11px] text-slate-600 hover:text-slate-900 inline-flex items-center gap-1 cursor-pointer"
                      >
                        {copiedSecret ? (
                          <Check className="w-3 h-3 text-emerald-600" />
                        ) : (
                          <Copy className="w-3 h-3" />
                        )}
                        <span>{copiedSecret ? 'Copied' : 'Copy'}</span>
                      </button>
                    )}
                  </div>
                </div>
                <div className="relative">
                  <input
                    type={showWhSecret ? 'text' : 'password'}
                    value={whSecret}
                    onChange={(e) => setWhSecret(e.target.value)}
                    placeholder="Optional secret used to sign X-Veylo-Signature: t=...,v1=..."
                    className="w-full h-9 pl-3 pr-9 text-xs font-mono bg-white border border-slate-200 rounded-lg"
                  />
                  <button
                    type="button"
                    onClick={() => setShowWhSecret((v) => !v)}
                    aria-label={showWhSecret ? 'Hide signing secret' : 'Show signing secret'}
                    className="absolute right-2.5 top-2 text-slate-400 hover:text-slate-700 cursor-pointer"
                  >
                    {showWhSecret ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                  </button>
                </div>
              </div>

              {whError && (
                <div className="p-2.5 bg-red-50 border border-red-200 rounded-lg text-xs font-medium text-red-700">
                  {whError}
                </div>
              )}
              {whNotice && (
                <div className="p-2.5 bg-emerald-50 border border-emerald-200 rounded-lg text-xs font-medium text-emerald-800">
                  {whNotice}
                </div>
              )}

              <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                <label className="inline-flex items-center gap-2 text-xs text-slate-700 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={whEnabled}
                    onChange={(e) => setWhEnabled(e.target.checked)}
                    className="rounded border-slate-300"
                  />
                  <span>Enable webhook immediately</span>
                </label>

                <button
                  type="submit"
                  disabled={savingWebhook}
                  className="px-4 h-9 bg-blue-600 hover:bg-blue-700 disabled:opacity-60 text-white text-xs font-semibold rounded-lg cursor-pointer"
                >
                  {savingWebhook
                    ? 'Saving...'
                    : editingWebhookId
                      ? 'Save Changes'
                      : 'Save Outbound Webhook'}
                </button>
              </div>
            </form>

            {/* Saved Webhooks List */}
            <div className="space-y-2.5">
              {webhooks.length === 0 ? (
                <p className="text-xs text-slate-500 text-center py-4">
                  No outbound webhooks configured yet. Add an n8n, Zapier, Make, or Slack webhook URL above.
                </p>
              ) : (
                webhooks.map((wh) => (
                  <div
                    key={wh.id}
                    className="p-4 border border-slate-200 rounded-xl flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                  >
                    <div className="min-w-0 space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-sm font-semibold text-slate-900">{wh.name}</span>
                        <span
                          className={`text-xs font-medium ${
                            wh.enabled ? 'text-emerald-700' : 'text-slate-400'
                          }`}
                        >
                          · {wh.enabled ? 'Enabled' : 'Paused'}
                        </span>
                        {wh.signingSecret && (
                          <span className="text-[11px] font-mono text-slate-500">
                            · HMAC signed
                          </span>
                        )}
                      </div>
                      <p className="text-xs font-mono text-slate-500 truncate">{wh.url}</p>
                      <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                        {wh.events.map((ev) => (
                          <span
                            key={ev}
                            className="px-1.5 py-0.5 text-[11px] font-mono bg-slate-100 text-slate-700 rounded border border-slate-200"
                          >
                            {ev}
                          </span>
                        ))}
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-2 shrink-0">
                      <button
                        type="button"
                        disabled={testingWebhookId === wh.id}
                        onClick={() => void handleTestWebhook(wh.id)}
                        className="px-2.5 py-1.5 text-xs font-medium text-blue-700 bg-blue-50 border border-blue-200 hover:bg-blue-100 disabled:opacity-50 rounded-lg inline-flex items-center gap-1 cursor-pointer"
                      >
                        <Send className="w-3 h-3" />
                        <span>
                          {testingWebhookId === wh.id ? 'Sending...' : 'Send Test Webhook'}
                        </span>
                      </button>
                      <button
                        type="button"
                        onClick={() => handleStartEditWebhook(wh)}
                        aria-label={`Edit ${wh.name}`}
                        className="p-1.5 text-slate-500 hover:text-slate-800 border border-slate-200 rounded-lg cursor-pointer"
                      >
                        <Pencil className="w-3.5 h-3.5" />
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          void actions.saveOutboundWebhook({
                            id: wh.id,
                            name: wh.name,
                            url: wh.url,
                            enabled: !wh.enabled,
                            events: wh.events,
                            signingSecret: wh.signingSecret,
                          })
                        }
                        className="px-2.5 py-1.5 text-xs font-medium text-slate-700 border border-slate-200 hover:bg-slate-50 rounded-lg cursor-pointer"
                      >
                        {wh.enabled ? 'Pause' : 'Enable'}
                      </button>
                      <button
                        type="button"
                        onClick={() => void actions.deleteOutboundWebhook(wh.id)}
                        aria-label={`Delete ${wh.name}`}
                        className="p-1.5 text-slate-400 hover:text-red-600 cursor-pointer"
                      >
                        <Trash2 className="w-4 h-4" />
                      </button>
                    </div>
                  </div>
                ))
              )}
            </div>

            {/* Delivery Log Table */}
            {webhookLogs.length > 0 && (
              <div className="space-y-2 pt-2">
                <h4 className="text-xs font-semibold text-slate-800">Recent Webhook Deliveries</h4>
                <div className="border border-slate-200 rounded-xl overflow-x-auto">
                  <table className="w-full text-left border-collapse text-xs">
                    <thead>
                      <tr className="bg-slate-50 border-b border-slate-200 text-slate-500 font-medium">
                        <th className="py-2.5 px-3">Timestamp</th>
                        <th className="py-2.5 px-3">Webhook</th>
                        <th className="py-2.5 px-3">Event</th>
                        <th className="py-2.5 px-3">Status</th>
                        <th className="py-2.5 px-3 text-right">Latency</th>
                        <th className="py-2.5 px-3">Response</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {webhookLogs.slice(0, 15).map((log) => (
                        <tr key={log.id} className="hover:bg-slate-50/70">
                          <td className="py-2 px-3 font-mono tabular-nums text-slate-500 whitespace-nowrap">
                            {formatTimestamp(log.createdAt)}
                          </td>
                          <td className="py-2 px-3 font-medium text-slate-800 whitespace-nowrap">
                            {log.webhookName}
                          </td>
                          <td className="py-2 px-3 font-mono text-slate-700 whitespace-nowrap">
                            {log.event}
                          </td>
                          <td className="py-2 px-3 font-mono tabular-nums whitespace-nowrap">
                            <span
                              className={`px-1.5 py-0.5 rounded font-semibold ${
                                log.ok
                                  ? 'bg-emerald-50 text-emerald-700'
                                  : 'bg-red-50 text-red-700'
                              }`}
                            >
                              {log.statusCode || 'ERR'}
                            </span>
                          </td>
                          <td className="py-2 px-3 text-right font-mono tabular-nums text-slate-500 whitespace-nowrap">
                            {log.latencyMs} ms
                          </td>
                          <td className="py-2 px-3 text-slate-500 truncate max-w-[220px]">
                            {log.responsePreview || '—'}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
};
