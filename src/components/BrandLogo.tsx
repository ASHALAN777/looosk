import React, { useState } from 'react';

export interface BrandLogoProps {
  theme?: 'light' | 'dark';
  compact?: boolean;
  size?: 'sm' | 'md' | 'lg';
  wordmarkText?: string;
  subtitle?: string;
  showWordmark?: boolean;
  className?: string;
}

const SIZE_MAP = {
  sm: { box: 'w-7 h-7', wordImg: 'h-4', text: 'text-sm' },
  md: { box: 'w-8 h-8', wordImg: 'h-[18px]', text: 'text-[15px]' },
  lg: { box: 'w-9 h-9', wordImg: 'h-5', text: 'text-lg' },
} as const;

export const BrandLogo: React.FC<BrandLogoProps> = ({
  theme = 'light',
  compact = false,
  size = 'md',
  wordmarkText = 'Veylo',
  subtitle,
  showWordmark = true,
  className = '',
}) => {
  const [iconSrcIndex, setIconSrcIndex] = useState(0);
  const [wordmarkFailed, setWordmarkFailed] = useState(false);

  const iconCandidates = ['/logo.svg', '/logo.png'];
  const dims = SIZE_MAP[size];
  const isVeyloBrand = wordmarkText.trim() === 'Veylo';
  const workspaceInitial = (wordmarkText.trim().charAt(0) || 'W').toUpperCase();

  const handleIconError = () => {
    setIconSrcIndex((prev) => prev + 1);
  };

  return (
    <div className={`inline-flex items-center gap-2.5 min-w-0 ${className}`}>
      <span
        className={`${dims.box} rounded-lg overflow-hidden shrink-0 inline-flex items-center justify-center ${
          theme === 'dark' ? 'ring-1 ring-white/15 shadow-xs' : 'shadow-xs'
        }`}
      >
        {!isVeyloBrand ? (
          <span
            aria-label={wordmarkText}
            className="w-full h-full bg-gradient-to-br from-blue-600 to-indigo-700 text-white font-display font-bold text-xs flex items-center justify-center"
          >
            {workspaceInitial}
          </span>
        ) : iconSrcIndex < iconCandidates.length ? (
          <img
            src={iconCandidates[iconSrcIndex]}
            alt="Veylo"
            onError={handleIconError}
            className="w-full h-full object-cover"
          />
        ) : (
          <svg
            viewBox="0 0 64 64"
            aria-label="Veylo"
            className="w-full h-full"
          >
            <defs>
              <linearGradient id="veyloBirdFallback" x1="0" y1="0" x2="1" y2="1">
                <stop offset="0%" stopColor="#1D6FF2" />
                <stop offset="100%" stopColor="#5B21B6" />
              </linearGradient>
            </defs>
            <rect width="64" height="64" rx="14" fill="url(#veyloBirdFallback)" />
            <path
              d="M12 18L30 24L35 42L19 29L30 50L52 24C49 20 43 21 39 27L35 42L12 18Z"
              fill="#FFFFFF"
            />
          </svg>
        )}
      </span>

      {!compact && showWordmark && (
        <div className="min-w-0 leading-tight">
          {theme === 'light' && !wordmarkFailed && isVeyloBrand ? (
            <img
              src="/wordmark.png"
              alt="Veylo"
              onError={() => setWordmarkFailed(true)}
              className={`${dims.wordImg} w-auto object-contain block`}
            />
          ) : (
            <span
              className={`${dims.text} font-bold tracking-tight font-display whitespace-nowrap block truncate ${
                theme === 'dark' ? 'text-white' : 'text-slate-900'
              }`}
            >
              {wordmarkText}
            </span>
          )}
          {subtitle && (
            <span
              className={`text-[11px] truncate block leading-tight mt-0.5 ${
                theme === 'dark' ? 'text-slate-400' : 'text-slate-500'
              }`}
            >
              {subtitle}
            </span>
          )}
        </div>
      )}
    </div>
  );
};
