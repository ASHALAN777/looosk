import React from 'react';

export interface SectionHeaderProps {
  /** Primary Lucide icon rendered inside the canonical 32x32 rounded-[8px] container. */
  icon: React.ComponentType<{ className?: string }>;
  /** Semantic main section heading text (renders inside <h1> by default). */
  title: React.ReactNode;
  /** Concise descriptive subtitle displayed beneath the title. */
  subtitle?: React.ReactNode;
  /** Optional inline metadata or quiet badge shown next to the title. */
  titleMeta?: React.ReactNode;
  /** Optional right-aligned contextual info, metrics, or action controls. */
  rightContent?: React.ReactNode;
  /** Optional internal navigation bar (e.g., tabs) attached flush below the header row. */
  children?: React.ReactNode;
  /** Flush edge-to-edge positioning matching the workspace main padding (-mx-4 sm:-mx-5 lg:-mx-6). Defaults to true. */
  flush?: boolean;
  /** Pulls flush header upward to sit directly beneath the top app bar (-mt-4 sm:-mt-5 lg:-mt-6). Defaults to false. */
  flushTop?: boolean;
  /** Sticks the header directly below the top navigation bar while scrolling. Defaults to false. */
  sticky?: boolean;
  /** Optional heading tag override (defaults to h1 for primary section landmarks). */
  headingTag?: 'h1' | 'h2';
  /** Optional extra className on the outer container. */
  className?: string;
  /** Optional data-testid for automated testing. */
  testId?: string;
}

/**
 * Canonical main-section heading modeled directly after the Veylo AI workspace header.
 * Provides consistent icon container, title/subtitle typography, light/dark pairing,
 * responsive wrapping, optional right-hand action slot, and optional flush tab rail.
 */
export function SectionHeader({
  icon: Icon,
  title,
  subtitle,
  titleMeta,
  rightContent,
  children,
  flush = true,
  flushTop = false,
  sticky = false,
  headingTag = 'h1',
  className = '',
  testId,
}: SectionHeaderProps) {
  const Heading = headingTag;

  const wrapperClasses = [
    'bg-white dark:bg-[#0F1623] border-b border-slate-200 dark:border-[#1E293B]',
    sticky ? 'sticky top-14 sm:top-16 z-20' : '',
    flush ? '-mx-4 sm:-mx-5 lg:-mx-6' : 'rounded-t-xl border border-slate-200 dark:border-[#1E293B]',
    flushTop ? '-mt-4 sm:-mt-5 lg:-mt-6' : '',
    className,
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <div data-testid={testId} className={wrapperClasses}>
      <div className="px-4 sm:px-5 lg:px-6 py-2.5 flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex items-center gap-2.5 min-w-0">
          <div className="w-8 h-8 rounded-[8px] bg-[#EFF6FF] dark:bg-[#172554] flex items-center justify-center shrink-0">
            <Icon className="w-4 h-4 text-[#2563EB] dark:text-[#60A5FA]" aria-hidden="true" />
          </div>
          <div className="min-w-0">
            <div className="flex items-center gap-2 flex-wrap min-w-0">
              <Heading className="text-base font-semibold font-display tracking-[-0.02em] text-slate-900 dark:text-slate-100 truncate">
                {title}
              </Heading>
              {titleMeta}
            </div>
            {subtitle && (
              <p className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
                {subtitle}
              </p>
            )}
          </div>
        </div>

        {rightContent && (
          <div className="flex items-center gap-2 flex-wrap shrink-0 max-w-full">
            {rightContent}
          </div>
        )}
      </div>
      {children}
    </div>
  );
}
