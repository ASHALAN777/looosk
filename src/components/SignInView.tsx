import React, { useState } from 'react';
import { ArrowRight, BarChart3, CheckCircle2, Layers, Users } from 'lucide-react';

interface SignInViewProps {
  onSignIn: () => Promise<void>;
  authError: string | null;
}

export const SignInView: React.FC<SignInViewProps> = ({ onSignIn, authError }) => {
  const [signingIn, setSigningIn] = useState(false);
  const [imgError, setImgError] = useState(false);

  const handleSignIn = async () => {
    setSigningIn(true);
    try {
      await onSignIn();
    } finally {
      setSigningIn(false);
    }
  };

  return (
    <div className="min-h-screen bg-slate-50 flex flex-col justify-between">
      <header className="w-full max-w-6xl mx-auto px-6 py-5 flex items-center justify-between gap-8 border-b border-slate-200">
        <span className="text-lg font-bold tracking-tight text-slate-900 font-display whitespace-nowrap shrink-0">
          Veylo CRM
        </span>
        <nav className="hidden md:flex items-center gap-6 text-sm font-medium text-slate-600">
          <span className="whitespace-nowrap shrink-0">Sales Pipeline</span>
          <span className="whitespace-nowrap shrink-0">Contact 360</span>
          <span className="whitespace-nowrap shrink-0">Outreach</span>
          <span className="whitespace-nowrap shrink-0">Forecasting</span>
        </nav>
        <button
          type="button"
          onClick={handleSignIn}
          disabled={signingIn}
          className="px-4 py-2 text-sm font-medium text-white bg-blue-600 rounded-lg hover:bg-blue-700 disabled:opacity-60 transition-colors whitespace-nowrap shrink-0"
        >
          {signingIn ? 'Signing in...' : 'Sign in with Google'}
        </button>
      </header>

      <main className="flex-1 w-full max-w-6xl mx-auto px-6 py-10 lg:py-16 flex items-center">
        <div className="w-full grid grid-cols-1 lg:grid-cols-12 gap-10 items-stretch">
          <div className="lg:col-span-6 flex flex-col justify-center">
            <p className="text-xs font-medium text-blue-700 tracking-wide">
              Built for small and micro teams
            </p>
            <h1 className="mt-3 text-3xl sm:text-4xl font-bold tracking-tight text-slate-900 font-display leading-tight text-balance">
              Enterprise CRM clarity without enterprise bloat.
            </h1>
            <p className="mt-4 text-base text-slate-600 leading-relaxed max-w-xl">
              Manage every lead, account, deal stage, and follow-up sequence in one unified workspace. Combines structured account modeling with drag-and-drop pipeline execution.
            </p>

            <div className="mt-8 space-y-4 border-t border-slate-200 pt-6">
              <div className="flex items-start gap-3">
                <Layers className="w-5 h-5 text-blue-600 shrink-0 mt-0.5" />
                <div>
                  <h2 className="text-sm font-semibold text-slate-900">Visual Deal Pipeline &amp; Weighted Forecast</h2>
                  <p className="text-sm text-slate-600">Drag opportunities across stages with live probability weighting and monthly goal tracking.</p>
                </div>
              </div>
              <div className="flex items-start gap-3">
                <Users className="w-5 h-5 text-blue-600 shrink-0 mt-0.5" />
                <div>
                  <h2 className="text-sm font-semibold text-slate-900">360° Contact &amp; Company Timelines</h2>
                  <p className="text-sm text-slate-600">Track lifecycle stages, lead scores, calls, emails, and tasks in a single chronological feed.</p>
                </div>
              </div>
              <div className="flex items-start gap-3">
                <BarChart3 className="w-5 h-5 text-blue-600 shrink-0 mt-0.5" />
                <div>
                  <h2 className="text-sm font-semibold text-slate-900">Templates, Web Lead Forms &amp; CSV Reports</h2>
                  <p className="text-sm text-slate-600">Capture inbound leads, personalize outreach templates, and export clean sales analytics.</p>
                </div>
              </div>
            </div>

            <div className="mt-8 flex flex-col sm:flex-row sm:items-center gap-4">
              <button
                type="button"
                onClick={handleSignIn}
                disabled={signingIn}
                className="inline-flex items-center justify-center gap-2 px-5 py-3 text-sm font-semibold text-white bg-blue-600 rounded-lg hover:bg-blue-700 disabled:opacity-60 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
              >
                <span>{signingIn ? 'Connecting workspace...' : 'Continue with Google'}</span>
                <ArrowRight className="w-4 h-4" />
              </button>
              <div className="flex items-center gap-2 text-xs text-slate-500">
                <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
                <span>Private workspace · Instant sample data included</span>
              </div>
            </div>

            {authError && (
              <div className="mt-4 p-3 bg-red-50 border border-red-200 rounded-lg text-sm text-red-700">
                {authError}
              </div>
            )}
          </div>

          <div className="lg:col-span-6 flex">
            <div className="w-full bg-white border border-slate-200 rounded-xl overflow-hidden flex flex-col">
              <div className="flex-1 min-h-[280px] bg-slate-100 relative overflow-hidden">
                {!imgError ? (
                  <img
                    src="/src/assets/images/crm_login_hero_1794328076182.jpg"
                    alt="Modern small business studio office desk with natural daylight"
                    referrerPolicy="no-referrer"
                    onError={() => setImgError(true)}
                    className="w-full h-full object-cover"
                  />
                ) : (
                  <div className="w-full h-full flex flex-col items-center justify-center p-8 bg-slate-100 text-slate-600">
                    <Layers className="w-10 h-10 text-blue-600 mb-3" />
                    <p className="text-sm font-medium text-slate-800">Veylo Revenue Workspace</p>
                    <p className="text-xs text-slate-500 mt-1">Contacts · Companies · Pipeline · Outreach</p>
                  </div>
                )}
              </div>
              <div className="p-5 bg-white border-t border-slate-200 grid grid-cols-3 gap-4">
                <div>
                  <p className="text-xs text-slate-500">Pipeline Stages</p>
                  <p className="mt-1 text-base font-semibold text-slate-900 font-mono tabular-nums">6 Stages</p>
                </div>
                <div>
                  <p className="text-xs text-slate-500">Lead Scoring</p>
                  <p className="mt-1 text-base font-semibold text-slate-900 font-mono tabular-nums">0 – 100</p>
                </div>
                <div>
                  <p className="text-xs text-slate-500">Cloud Sync</p>
                  <p className="mt-1 text-base font-semibold text-slate-900 font-mono tabular-nums">Real-time</p>
                </div>
              </div>
            </div>
          </div>
        </div>
      </main>

      <footer className="w-full max-w-6xl mx-auto px-6 py-4 border-t border-slate-200 flex items-center justify-between text-xs text-slate-500">
        <span>Veylo CRM</span>
        <span>Private multi-object sales &amp; customer workspace</span>
      </footer>
    </div>
  );
};
