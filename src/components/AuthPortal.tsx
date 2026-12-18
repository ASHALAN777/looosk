import React, { useEffect, useMemo, useState } from 'react';
import {
  ArrowLeft,
  Check,
  Eye,
  EyeOff,
  KeyRound,
  Loader2,
  Lock,
  Mail,
  RefreshCw,
  ShieldCheck,
  UserPlus,
} from 'lucide-react';
import heroImg from '../assets/images/crm_login_hero_1794328076182.jpg';
import { CrmActions } from '../hooks/useCrmData';
import type { AuthViewMode } from '../lib/authRouting';
import { isFirebaseConfigured } from '../lib/firebase';
import { BrandLogo } from './BrandLogo';

export type { AuthViewMode };

interface AuthPortalProps {
  initialMode?: AuthViewMode;
  needsEmailVerification: boolean;
  pendingEmail?: string;
  pendingInviteCode?: string;
  pendingPlatformInviteCode?: string;
  inviteError?: string | null;
  inviteNotice?: string | null;
  onInviteCodeChange?: (code: string) => void;
  onPlatformInviteCodeChange?: (code: string) => void;
  onModeChange?: (mode: AuthViewMode) => void;
  onTryLiveDemo?: () => void;
  onClose: () => void;
  actions: CrmActions;
}

export const AuthPortal: React.FC<AuthPortalProps> = ({
  initialMode = 'login',
  needsEmailVerification,
  pendingEmail = '',
  pendingInviteCode = '',
  pendingPlatformInviteCode = '',
  inviteError = null,
  inviteNotice = null,
  onInviteCodeChange,
  onPlatformInviteCodeChange,
  onModeChange,
  onTryLiveDemo,
  onClose,
  actions,
}) => {
  const [mode, setMode] = useState<AuthViewMode>(initialMode);
  const [fullName, setFullName] = useState('');
  const [email, setEmail] = useState(pendingEmail);
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [inviteCodeInput, setInviteCodeInput] = useState(
    pendingPlatformInviteCode || pendingInviteCode
  );
  const [showInviteInput, setShowInviteInput] = useState<boolean>(
    Boolean(pendingPlatformInviteCode || pendingInviteCode)
  );
  const [showPassword, setShowPassword] = useState(false);

  const [submitting, setSubmitting] = useState(false);
  const [googleLoading, setGoogleLoading] = useState(false);
  const [microsoftLoading, setMicrosoftLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    setMode(initialMode);
    setError(null);
    setNotice(null);
  }, [initialMode]);

  useEffect(() => {
    if (pendingPlatformInviteCode) {
      setInviteCodeInput(pendingPlatformInviteCode);
      setShowInviteInput(true);
    } else if (pendingInviteCode) {
      setInviteCodeInput(pendingInviteCode);
      setShowInviteInput(true);
    }
  }, [pendingInviteCode, pendingPlatformInviteCode]);

  useEffect(() => {
    if (pendingEmail && !email) {
      setEmail(pendingEmail);
    }
  }, [pendingEmail, email]);

  const passwordChecks = useMemo(() => {
    return {
      minLength: password.length >= 8,
      hasUpper: /[A-Z]/.test(password),
      hasLower: /[a-z]/.test(password),
      hasNumOrSymbol: /[0-9!@#$%^&*()_+\-=[\]{};':"\\|,.<>/?]/.test(password),
    };
  }, [password]);

  const passedRulesCount = Object.values(passwordChecks).filter(Boolean).length;

  const switchMode = (next: AuthViewMode) => {
    setMode(next);
    setError(null);
    setNotice(null);
    onModeChange?.(next);
  };

  const applyInviteCodeChange = (rawCode: string) => {
    const cleaned = rawCode.trim().toUpperCase();
    if (cleaned.startsWith('KSTA-')) {
      onPlatformInviteCodeChange?.(cleaned);
    } else {
      onInviteCodeChange?.(cleaned);
    }
  };

  const handleGoogleSignIn = async () => {
    setError(null);
    setNotice(null);
    if (inviteCodeInput.trim()) {
      applyInviteCodeChange(inviteCodeInput);
    }
    setGoogleLoading(true);
    let redirecting = false;
    try {
      const res = await actions.signInWithGoogle();
      if (res.redirected) {
        redirecting = true;
        return;
      }
      if (res.ok) {
        onClose();
      }
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : 'Google sign-in was cancelled or blocked by browser popup settings.'
      );
    } finally {
      if (!redirecting) {
        setGoogleLoading(false);
      }
    }
  };

  const handleMicrosoftSignIn = async () => {
    setError(null);
    setNotice(null);
    if (inviteCodeInput.trim()) {
      applyInviteCodeChange(inviteCodeInput);
    }
    setMicrosoftLoading(true);
    let redirecting = false;
    try {
      const res = await actions.signInWithMicrosoft();
      if (res.redirected) {
        redirecting = true;
        return;
      }
      if (res.ok) {
        onClose();
      }
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : 'Microsoft sign-in failed or is not yet enabled in Firebase Console.'
      );
    } finally {
      if (!redirecting) {
        setMicrosoftLoading(false);
      }
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setNotice(null);

    const cleanEmail = email.trim();
    if (!cleanEmail || !cleanEmail.includes('@')) {
      setError('Please enter a valid email address.');
      return;
    }

    if (mode === 'reset') {
      setSubmitting(true);
      try {
        await actions.sendPasswordReset(cleanEmail);
        setNotice(
          `Password reset link sent to ${cleanEmail}. Check your inbox (and spam folder), then sign in with your new password.`
        );
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Unable to send reset email.');
      } finally {
        setSubmitting(false);
      }
      return;
    }

    if (mode === 'signup') {
      if (!fullName.trim()) {
        setError('Please enter your full name.');
        return;
      }
      if (password.length < 8) {
        setError('Please choose a password of at least 8 characters.');
        return;
      }
      if (password !== confirmPassword) {
        setError('Passwords do not match.');
        return;
      }
      setSubmitting(true);
      try {
        const cleanedInvite = inviteCodeInput.trim().toUpperCase();
        if (cleanedInvite) {
          applyInviteCodeChange(cleanedInvite);
        }
        const res = await actions.signUpWithEmail(
          fullName.trim(),
          cleanEmail,
          password,
          cleanedInvite || undefined
        );
        if (!res.needsVerification) {
          onClose();
        } else {
          setNotice(
            `Account created! We sent a verification link to ${cleanEmail}. Verify your email to unlock ${
              cleanedInvite.startsWith('KSTA-')
                ? 'your operations invitation'
                : cleanedInvite
                  ? 'your invited team workspace'
                  : 'Firestore cloud sync'
            }.`
          );
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Unable to create account.');
      } finally {
        setSubmitting(false);
      }
      return;
    }

    // mode === 'login'
    if (!password) {
      setError('Please enter your password.');
      return;
    }
    setSubmitting(true);
    try {
      const res = await actions.signInWithEmail(cleanEmail, password);
      if (!res.needsVerification) {
        onClose();
      } else {
        setNotice('Signed in — please verify your email address to activate cloud sync.');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to sign in.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleRefreshVerification = async () => {
    setError(null);
    setNotice(null);
    setSubmitting(true);
    try {
      const verified = await actions.refreshAuthUser();
      if (verified) {
        onClose();
      } else {
        setError('Email is not verified yet. Click the verification link in your inbox, then retry.');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to refresh verification status.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleResendVerification = async () => {
    setError(null);
    setNotice(null);
    setSubmitting(true);
    try {
      await actions.resendVerificationEmail();
      setNotice(`Fresh verification email sent to ${pendingEmail || email}.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to resend verification email.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      data-testid="auth-standalone-page"
      data-auth-mode={mode}
      className="min-h-screen w-full overflow-x-hidden bg-[#F8FAFC] dark:bg-[#090D16] flex flex-col lg:flex-row"
    >
      {/* Left Brand / Security Panel */}
      <div className="hidden lg:flex lg:w-[44%] xl:w-[42%] bg-[#0B1120] dark:bg-[#090D16] border-r border-transparent dark:border-[#1E293B] text-white relative overflow-hidden flex-col justify-between p-8 xl:p-10 shrink-0">
        <img
          src={heroImg}
          alt="Veylo CRM workspace"
          className="absolute inset-0 w-full h-full object-cover opacity-20 pointer-events-none"
        />
        <div className="relative z-10 flex items-center justify-between gap-4">
          <BrandLogo
            theme="dark"
            size="lg"
            wordmarkText="Veylo"
            subtitle="Dual-Mode Revenue CRM"
          />
          <button
            type="button"
            data-testid="auth-try-live-demo"
            onClick={onTryLiveDemo ?? onClose}
            className="h-9 px-3.5 text-xs font-semibold text-white bg-[#2563EB] hover:bg-[#1D4ED8] rounded-lg inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer transition-colors studio-press"
          >
            <span>Try Live Demo</span>
          </button>
        </div>

        <div className="relative z-10 space-y-6 max-w-md">
          <div className="inline-flex items-center gap-2 px-3 py-1.5 bg-[#0B1120]/80 dark:bg-[#161F30] border border-[rgba(255,255,255,0.1)] dark:border-[#1E293B] rounded-lg text-xs font-medium text-emerald-400">
            <ShieldCheck className="w-4 h-4" />
            <span>
              {mode === 'signup'
                ? 'New Cloud Workspace Setup'
                : mode === 'reset'
                  ? 'Account Recovery'
                  : 'Verified Zero-Trust Firestore Sync'}
            </span>
          </div>
          <h1 className="text-3xl font-bold tracking-tight font-display leading-tight text-white">
            {mode === 'signup'
              ? 'Create your workspace and launch your CRM in under 60 seconds.'
              : mode === 'reset'
                ? 'Recover secure access to your workspace in one step.'
                : 'Sign in to sync pipelines, contacts, quotes & backups across every device.'}
          </h1>
          <div className="space-y-3 text-sm text-[#94A3B8]">
            <div className="flex items-start gap-2.5">
              <Check className="w-4 h-4 text-[#059669] shrink-0 mt-0.5" />
              <span>Strict per-owner ABAC security rules with verified identity checks</span>
            </div>
            <div className="flex items-start gap-2.5">
              <Check className="w-4 h-4 text-[#059669] shrink-0 mt-0.5" />
              <span>Instant switch between Simple daily CRM &amp; Complete enterprise suite</span>
            </div>
            <div className="flex items-start gap-2.5">
              <Check className="w-4 h-4 text-[#059669] shrink-0 mt-0.5" />
              <span>1-click JSON database export &amp; restore anytime with zero lock-in</span>
            </div>
          </div>
        </div>

        <p className="relative z-10 text-xs text-[#64748B]">
          Protected by Firebase Authentication, rate-limited API proxy &amp; strict server headers.
        </p>
      </div>

      {/* Right Auth Form Column */}
      <div className="flex-1 min-w-0 flex flex-col justify-center px-5 py-5 sm:px-8 lg:px-12 lg:py-6 bg-[#F8FAFC] dark:bg-[#090D16]">
        <div className="w-full max-w-md mx-auto">
          <div className="flex items-center justify-between gap-3 mb-4 lg:hidden">
            <BrandLogo theme="light" size="md" wordmarkText="Veylo" />
            <button
              type="button"
              data-testid="auth-try-live-demo-mobile"
              onClick={onTryLiveDemo ?? onClose}
              className="h-9 px-3 text-xs font-semibold text-white bg-[#2563EB] hover:bg-[#1D4ED8] rounded-lg inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer transition-colors studio-press"
            >
              <span>Try Live Demo</span>
            </button>
          </div>

          {needsEmailVerification ? (
            <div className="studio-card p-6 sm:p-8 space-y-5 rounded-2xl bg-white dark:bg-[#0F1623] border border-slate-200 dark:border-[#1E293B]">
              <div className="w-10 h-10 rounded-lg bg-amber-500/10 dark:bg-[#451A03] border border-amber-500/20 dark:border-[#451A03] flex items-center justify-center text-amber-700 dark:text-[#FCD34D]">
                <Mail className="w-5 h-5" />
              </div>
              <div>
                <h2 className="text-xl font-bold text-[#0F172A] dark:text-[#F8FAFC] font-display">
                  Verify your email address
                </h2>
                <p className="text-sm text-[#64748B] dark:text-[#94A3B8] mt-1.5">
                  You&apos;re signed in as{' '}
                  <span className="font-semibold text-[#0F172A] dark:text-[#F8FAFC]">{pendingEmail || email}</span>. For
                  security, cloud Firestore sync requires a verified email address.
                </p>
              </div>

              {(error || inviteError) && (
                <div className="p-3 bg-red-500/10 dark:bg-[#4C0519] border border-red-500/20 dark:border-[#4C0519] rounded-lg text-xs text-[#DC2626] dark:text-[#FDA4AF]">
                  {error || inviteError}
                </div>
              )}
              {(notice || inviteNotice) && (
                <div className="p-3 bg-emerald-500/10 dark:bg-[#064E3B] border border-emerald-500/20 dark:border-[#064E3B] rounded-lg text-xs font-medium text-[#059669] dark:text-[#6EE7B7]">
                  {notice || inviteNotice}
                </div>
              )}

              <div className="space-y-2.5">
                <button
                  type="button"
                  disabled={submitting}
                  onClick={handleRefreshVerification}
                  className="w-full h-10 px-4 bg-[#2563EB] hover:bg-[#1D4ED8] disabled:opacity-50 text-white text-sm font-semibold rounded-lg inline-flex items-center justify-center gap-2 cursor-pointer studio-press"
                >
                  {submitting ? (
                    <Loader2 className="w-4 h-4 animate-spin" />
                  ) : (
                    <RefreshCw className="w-4 h-4" />
                  )}
                  <span>{submitting ? 'Setting up workspace...' : "I've Verified — Unlock Cloud Sync"}</span>
                </button>

                <button
                  type="button"
                  disabled={submitting}
                  onClick={handleResendVerification}
                  className="w-full h-10 px-4 bg-white dark:bg-[#161F30] border border-[rgba(15,23,42,0.12)] dark:border-[#1E293B] hover:bg-[#F4F7FA] dark:hover:bg-[#1E293B] disabled:opacity-50 text-[#0F172A] dark:text-[#F8FAFC] text-sm font-medium rounded-lg cursor-pointer studio-press"
                >
                  Resend Verification Email
                </button>
              </div>

              <div className="pt-4 border-t border-[rgba(15,23,42,0.06)] dark:border-[#1E293B] flex items-center justify-between text-xs">
                <button
                  type="button"
                  onClick={() => actions.signOut()}
                  className="text-[#64748B] dark:text-[#94A3B8] hover:text-[#0F172A] dark:hover:text-[#F8FAFC] font-medium cursor-pointer"
                >
                  Sign out &amp; switch account
                </button>
                <button
                  type="button"
                  onClick={onTryLiveDemo ?? onClose}
                  className="text-[#2563EB] hover:underline font-medium cursor-pointer"
                >
                  Try Live Demo meanwhile
                </button>
              </div>
            </div>
          ) : (
            <div className="studio-card p-5 sm:p-6 space-y-3.5 border border-[rgba(15,23,42,0.08)] dark:border-[#1E293B] bg-white dark:bg-[#0F1623] text-[#0F172A] dark:text-[#F8FAFC] rounded-2xl">
              {!isFirebaseConfigured && (
                <div
                  data-testid="firebase-env-missing-banner"
                  className="p-3 bg-amber-500/10 dark:bg-[#451A03] border border-amber-500/20 dark:border-[#451A03] rounded-lg text-xs text-amber-900 dark:text-[#FCD34D] space-y-1"
                >
                  <p className="font-semibold">Firebase Environment Configuration Needed</p>
                  <p className="text-[11px] leading-relaxed">
                    Set <span className="font-mono">VITE_FIREBASE_API_KEY</span>,{' '}
                    <span className="font-mono">VITE_FIREBASE_PROJECT_ID</span>, and{' '}
                    <span className="font-mono">VITE_FIREBASE_APP_ID</span> in{' '}
                    <span className="font-mono">.env</span> (or hosting secrets) to enable account
                    sign-in, or explore the Interactive Live Demo below.
                  </p>
                </div>
              )}
              {/* Mode Tabs */}
              <div
                role="tablist"
                aria-label="Authentication mode"
                className="studio-segmented grid grid-cols-3 p-1 bg-[#F1F5F9] dark:bg-[#161F30] border border-[#E2E8F0] dark:border-[#1E293B]"
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={mode === 'login'}
                  onClick={() => switchMode('login')}
                  className={`py-1.5 text-xs font-semibold rounded-[6px] transition-colors cursor-pointer ${
                    mode === 'login'
                      ? 'bg-white dark:bg-[#1E293B] text-[#0B1120] dark:text-[#F8FAFC] shadow-sm'
                      : 'text-[#64748B] dark:text-[#94A3B8] hover:text-[#0F172A] dark:hover:text-[#F8FAFC]'
                  }`}
                >
                  Sign In
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={mode === 'signup'}
                  onClick={() => switchMode('signup')}
                  className={`py-1.5 text-xs font-semibold rounded-[6px] transition-colors cursor-pointer ${
                    mode === 'signup'
                      ? 'bg-white dark:bg-[#1E293B] text-[#0B1120] dark:text-[#F8FAFC] shadow-sm'
                      : 'text-[#64748B] dark:text-[#94A3B8] hover:text-[#0F172A] dark:hover:text-[#F8FAFC]'
                  }`}
                >
                  Sign Up
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={mode === 'reset'}
                  onClick={() => switchMode('reset')}
                  className={`py-1.5 text-xs font-semibold rounded-[6px] transition-colors cursor-pointer ${
                    mode === 'reset'
                      ? 'bg-white dark:bg-[#1E293B] text-[#0B1120] dark:text-[#F8FAFC] shadow-sm'
                      : 'text-[#64748B] dark:text-[#94A3B8] hover:text-[#0F172A] dark:hover:text-[#F8FAFC]'
                  }`}
                >
                  Reset
                </button>
              </div>

              <div>
                <h2 className="text-lg font-bold text-[#0F172A] dark:text-[#F8FAFC] font-display leading-snug">
                  {mode === 'login'
                    ? 'Welcome back'
                    : mode === 'signup'
                      ? 'Create your Veylo account'
                      : 'Reset your password'}
                </h2>
                <p className="text-xs text-[#64748B] dark:text-[#94A3B8] mt-0.5">
                  {mode === 'login'
                    ? 'Sign in with Google or your workspace email and password.'
                    : mode === 'signup'
                      ? 'Start with verified cloud sync and automatic workspace backups.'
                      : "Enter your account email and we'll send a secure reset link."}
                </p>
              </div>

              {mode !== 'reset' && (
                <>
                  <div className="space-y-2">
                    <button
                      type="button"
                      disabled={googleLoading || microsoftLoading || submitting}
                      onClick={handleGoogleSignIn}
                      className="studio-press w-full h-9 px-4 bg-white dark:bg-[#161F30] border border-[rgba(15,23,42,0.12)] dark:border-[#1E293B] hover:bg-[#F4F7FA] dark:hover:bg-[#1E293B] disabled:opacity-60 text-[#0F172A] dark:text-[#F8FAFC] text-xs font-semibold rounded-lg inline-flex items-center justify-center gap-2 transition-colors cursor-pointer"
                    >
                      {googleLoading ? (
                        <Loader2 className="w-4 h-4 animate-spin shrink-0 text-[#2563EB]" />
                      ) : (
                        <svg className="w-4 h-4 shrink-0" viewBox="0 0 24 24" aria-hidden="true">
                          <path
                            fill="#4285F4"
                            d="M23.745 12.27c0-.7-.06-1.4-.19-2.07H12v4.51h6.6c-.29 1.52-1.14 2.82-2.4 3.68v3.05h3.88c2.27-2.09 3.665-5.17 3.665-9.17Z"
                          />
                          <path
                            fill="#34A853"
                            d="M12 24c3.24 0 5.95-1.08 7.93-2.91l-3.88-3.05c-1.08.72-2.45 1.16-4.05 1.16-3.12 0-5.77-2.11-6.72-4.96H1.29v3.14C3.26 21.3 7.31 24 12 24Z"
                          />
                          <path
                            fill="#FBBC05"
                            d="M5.28 14.24c-.24-.72-.38-1.49-.38-2.24s.14-1.52.38-2.24V6.62H1.29C.47 8.24 0 10.06 0 12s.47 3.76 1.29 5.38l3.99-3.14Z"
                          />
                          <path
                            fill="#EA4335"
                            d="M12 4.75c1.77 0 3.35.61 4.6 1.8l3.42-3.42C17.95 1.19 15.24 0 12 0 7.31 0 3.26 2.7 1.29 6.62l3.99 3.14c.95-2.85 3.6-4.96 6.72-4.96Z"
                          />
                        </svg>
                      )}
                      <span>{googleLoading ? 'Signing in with Google...' : 'Continue with Google'}</span>
                    </button>

                    <button
                      type="button"
                      data-testid="microsoft-signin-btn"
                      disabled={microsoftLoading || googleLoading || submitting}
                      onClick={handleMicrosoftSignIn}
                      className="studio-press w-full h-9 px-4 bg-white dark:bg-[#161F30] border border-[rgba(15,23,42,0.12)] dark:border-[#1E293B] hover:bg-[#F4F7FA] dark:hover:bg-[#1E293B] disabled:opacity-60 text-[#0F172A] dark:text-[#F8FAFC] text-xs font-semibold rounded-lg inline-flex items-center justify-center gap-2 transition-colors cursor-pointer"
                    >
                      {microsoftLoading ? (
                        <Loader2 className="w-4 h-4 animate-spin shrink-0 text-[#2563EB]" />
                      ) : (
                        <svg className="w-4 h-4 shrink-0" viewBox="0 0 21 21" aria-hidden="true">
                          <rect x="1" y="1" width="9" height="9" fill="#F25022" />
                          <rect x="11" y="1" width="9" height="9" fill="#7FBA00" />
                          <rect x="1" y="11" width="9" height="9" fill="#00A4EF" />
                          <rect x="11" y="11" width="9" height="9" fill="#FFB900" />
                        </svg>
                      )}
                      <span>
                        {microsoftLoading ? 'Signing in with Microsoft...' : 'Continue with Microsoft'}
                      </span>
                    </button>
                  </div>

                  <div className="relative flex items-center">
                    <div className="flex-1 border-t border-[rgba(15,23,42,0.08)] dark:border-[#1E293B]" />
                    <span className="px-3 text-[11px] text-[#94A3B8] bg-white dark:bg-[#0F1623]">or with email</span>
                    <div className="flex-1 border-t border-[rgba(15,23,42,0.08)] dark:border-[#1E293B]" />
                  </div>
                </>
              )}

              {(error || inviteError) && (
                <div className="p-2.5 bg-red-500/10 border border-red-500/20 rounded-lg text-xs text-[#DC2626]">
                  {error || inviteError}
                </div>
              )}

              {(notice || inviteNotice) && (
                <div className="p-2.5 bg-emerald-500/10 border border-emerald-500/20 rounded-lg text-xs font-medium text-[#059669]">
                  {notice || inviteNotice}
                </div>
              )}

              {inviteCodeInput.trim() && mode !== 'reset' && (
                <div
                  data-testid="auth-invite-notice"
                  className="p-2.5 bg-emerald-500/10 border border-emerald-500/20 rounded-lg text-xs text-[#059669]"
                >
                  {inviteCodeInput.trim().toUpperCase().startsWith('KSTA-') || pendingPlatformInviteCode ? (
                    <>
                      Accepting operations team invitation{' '}
                      <span className="font-mono font-semibold">
                        {inviteCodeInput.trim().toUpperCase()}
                      </span>{' '}
                      · Sign in or sign up with your invited email and verify it to activate console access.
                    </>
                  ) : (
                    <>
                      Joining team via invite code{' '}
                      <span className="font-mono font-semibold">
                        {inviteCodeInput.trim().toUpperCase()}
                      </span>{' '}
                      · Verified email binds automatically to your company workspace.
                    </>
                  )}
                </div>
              )}

              <form onSubmit={handleSubmit} className="space-y-3">
                {mode === 'signup' && (
                  <div>
                    <div className="flex items-center justify-between gap-2 mb-1">
                      <label
                        htmlFor="auth-fullname"
                        className="block text-xs font-medium text-[#0F172A] dark:text-[#F8FAFC]"
                      >
                        Full Name
                      </label>
                      {!showInviteInput && (
                        <button
                          type="button"
                          onClick={() => setShowInviteInput(true)}
                          className="text-[11px] font-medium text-[#2563EB] hover:underline cursor-pointer whitespace-nowrap"
                        >
                          Have a team invite code?
                        </button>
                      )}
                    </div>
                    <input
                      id="auth-fullname"
                      type="text"
                      required
                      autoComplete="name"
                      maxLength={80}
                      value={fullName}
                      onChange={(e) => setFullName(e.target.value)}
                      placeholder="Alex Rivera"
                      className="studio-input w-full h-9 px-3 text-sm text-[#0F172A] dark:text-[#F8FAFC]"
                    />
                  </div>
                )}

                {mode === 'signup' && showInviteInput && (
                  <div>
                    <div className="flex items-center justify-between gap-2 mb-1">
                      <label
                        htmlFor="auth-invite-code"
                        className="block text-xs font-medium text-[#0F172A] dark:text-[#F8FAFC]"
                      >
                        Team Invite Code (Optional)
                      </label>
                      {!pendingInviteCode && !pendingPlatformInviteCode && !inviteCodeInput.trim() && (
                        <button
                          type="button"
                          onClick={() => setShowInviteInput(false)}
                          className="text-[11px] text-[#64748B] dark:text-[#94A3B8] hover:text-[#0F172A] dark:hover:text-[#F8FAFC] cursor-pointer"
                        >
                          Hide
                        </button>
                      )}
                    </div>
                    <input
                      id="auth-invite-code"
                      type="text"
                      maxLength={32}
                      value={inviteCodeInput}
                      onChange={(e) => {
                        const next = e.target.value.toUpperCase();
                        setInviteCodeInput(next);
                        applyInviteCodeChange(next);
                      }}
                      placeholder="KST-XXXXXXXX"
                      className="studio-input w-full h-9 px-3 text-sm font-mono text-[#0F172A] dark:text-[#F8FAFC]"
                    />
                  </div>
                )}

                <div>
                  <label
                    htmlFor="auth-email"
                    className="block text-xs font-medium text-[#0F172A] dark:text-[#F8FAFC] mb-1"
                  >
                    Work Email
                  </label>
                  <input
                    id="auth-email"
                    type="email"
                    required
                    autoComplete="email"
                    maxLength={200}
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    placeholder="you@company.com"
                    className="studio-input w-full h-9 px-3 text-sm text-[#0F172A] dark:text-[#F8FAFC]"
                  />
                </div>

                {mode !== 'reset' && (
                  <div>
                    <div className="flex items-center justify-between mb-1">
                      <label
                        htmlFor="auth-password"
                        className="block text-xs font-medium text-[#0F172A] dark:text-[#F8FAFC]"
                      >
                        Password
                      </label>
                      {mode === 'login' && (
                        <button
                          type="button"
                          onClick={() => switchMode('reset')}
                          className="text-xs font-medium text-[#2563EB] hover:underline cursor-pointer"
                        >
                          Forgot password?
                        </button>
                      )}
                    </div>
                    <div className="relative">
                      <input
                        id="auth-password"
                        type={showPassword ? 'text' : 'password'}
                        required
                        autoComplete={mode === 'signup' ? 'new-password' : 'current-password'}
                        value={password}
                        onChange={(e) => setPassword(e.target.value)}
                        placeholder="••••••••"
                        className="studio-input w-full h-9 pl-3 pr-10 text-sm text-[#0F172A] dark:text-[#F8FAFC]"
                      />
                      <button
                        type="button"
                        onClick={() => setShowPassword((prev) => !prev)}
                        aria-label={showPassword ? 'Hide password' : 'Show password'}
                        className="absolute right-2.5 top-1/2 -translate-y-1/2 p-1 text-[#94A3B8] hover:text-[#0F172A] dark:hover:text-[#F8FAFC] cursor-pointer"
                      >
                        {showPassword ? (
                          <EyeOff className="w-4 h-4" />
                        ) : (
                          <Eye className="w-4 h-4" />
                        )}
                      </button>
                    </div>
                  </div>
                )}

                {mode === 'signup' && (
                  <>
                    <div>
                      <label
                        htmlFor="auth-confirm-password"
                        className="block text-xs font-medium text-[#0F172A] dark:text-[#F8FAFC] mb-1"
                      >
                        Confirm Password
                      </label>
                      <input
                        id="auth-confirm-password"
                        type={showPassword ? 'text' : 'password'}
                        required
                        autoComplete="new-password"
                        value={confirmPassword}
                        onChange={(e) => setConfirmPassword(e.target.value)}
                        placeholder="Repeat password"
                        className="studio-input w-full h-9 px-3 text-sm text-[#0F172A] dark:text-[#F8FAFC]"
                      />
                    </div>

                    {/* Compact Single-Row Password Strength Meter */}
                    <div className="space-y-1.5 pt-0.5">
                      <div className="flex items-center justify-between gap-2 text-[11px]">
                        <span className="font-medium text-[#64748B]">Password strength</span>
                        <span
                          className={`font-mono tabular-nums truncate ${
                            passedRulesCount >= 4
                              ? 'text-[#059669] font-semibold'
                              : passedRulesCount >= 2
                                ? 'text-amber-700'
                                : 'text-[#64748B]'
                          }`}
                        >
                          {passedRulesCount}/4 · 8+ chars, A-z &amp; 0-9
                        </span>
                      </div>
                      <div className="grid grid-cols-4 gap-1.5">
                        {[1, 2, 3, 4].map((step) => (
                          <div
                            key={step}
                            className={`h-1.5 rounded-sm transition-colors ${
                              passedRulesCount >= step
                                ? passedRulesCount >= 4
                                  ? 'bg-[#059669]'
                                  : passedRulesCount >= 2
                                    ? 'bg-amber-500'
                                    : 'bg-[#DC2626]'
                                : 'bg-[rgba(15,23,42,0.08)]'
                            }`}
                          />
                        ))}
                      </div>
                    </div>
                  </>
                )}

                <button
                  type="submit"
                  disabled={submitting || googleLoading || microsoftLoading}
                  className="studio-press w-full h-10 px-4 bg-[#2563EB] hover:bg-[#1D4ED8] disabled:opacity-60 text-white text-sm font-semibold rounded-lg inline-flex items-center justify-center gap-2 transition-colors cursor-pointer"
                >
                  {mode === 'login' ? (
                    <>
                      {submitting ? (
                        <Loader2 className="w-4 h-4 animate-spin" />
                      ) : (
                        <Lock className="w-4 h-4" />
                      )}
                      <span>{submitting ? 'Signing in...' : 'Sign In'}</span>
                    </>
                  ) : mode === 'signup' ? (
                    <>
                      {submitting ? (
                        <Loader2 className="w-4 h-4 animate-spin" />
                      ) : (
                        <UserPlus className="w-4 h-4" />
                      )}
                      <span>{submitting ? 'Creating account...' : 'Create Account'}</span>
                    </>
                  ) : (
                    <>
                      {submitting ? (
                        <Loader2 className="w-4 h-4 animate-spin" />
                      ) : (
                        <KeyRound className="w-4 h-4" />
                      )}
                      <span>{submitting ? 'Sending reset link...' : 'Send Reset Link'}</span>
                    </>
                  )}
                </button>
              </form>

              <div className="pt-3 border-t border-[rgba(15,23,42,0.06)] flex items-center justify-between text-xs text-[#64748B]">
                {mode === 'login' ? (
                  <>
                    <span>New to Veylo CRM?</span>
                    <button
                      type="button"
                      onClick={() => switchMode('signup')}
                      className="font-semibold text-[#2563EB] hover:underline cursor-pointer"
                    >
                      Create an account
                    </button>
                  </>
                ) : (
                  <>
                    <span>Already have an account?</span>
                    <button
                      type="button"
                      onClick={() => switchMode('login')}
                      className="font-semibold text-[#2563EB] hover:underline cursor-pointer"
                    >
                      Sign in instead
                    </button>
                  </>
                )}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
