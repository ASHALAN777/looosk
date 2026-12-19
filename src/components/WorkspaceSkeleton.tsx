import React from 'react';

export const WorkspaceSkeleton: React.FC = () => {
  return (
    <div
      data-testid="workspace-skeleton"
      aria-busy="true"
      aria-label="Loading Veylo CRM workspace"
      className="min-h-screen bg-[#F8FAFC] dark:bg-[#090D16] flex"
    >
      {/* Sidebar skeleton matching w-60 bg-[#0B1120] */}
      <aside className="hidden lg:flex w-60 bg-[#0B1120] border-r border-white/[0.08] flex-col shrink-0 h-screen sticky top-0">
        <div className="h-14 px-4 flex items-center border-b border-white/[0.08]">
          <div className="h-5 w-28 bg-white/10 rounded animate-pulse" />
        </div>
        <div className="px-4 py-3 border-b border-white/[0.08] space-y-1.5">
          <div className="h-3.5 w-32 bg-white/10 rounded animate-pulse" />
          <div className="h-3 w-24 bg-white/[0.06] rounded animate-pulse" />
        </div>
        <div className="flex-1 px-3 py-4 space-y-5">
          {[1, 2, 3].map((group) => (
            <div key={group} className="space-y-1.5">
              <div className="px-2.5 h-3 w-20 bg-slate-800 rounded animate-pulse" />
              <div className="space-y-1">
                {[1, 2, 3].map((item) => (
                  <div
                    key={item}
                    className="h-8 px-2.5 rounded-lg bg-slate-800/70 flex items-center gap-2.5 animate-pulse"
                  >
                    <div className="w-4 h-4 rounded bg-slate-700 shrink-0" />
                    <div className="h-3 w-24 rounded bg-slate-700" />
                  </div>
                ))}
              </div>
            </div>
          ))}
        </div>
        <div className="p-3 border-t border-slate-800 space-y-2">
          <div className="flex items-center gap-2.5 px-2 py-1">
            <div className="w-8 h-8 rounded-lg bg-slate-800 animate-pulse shrink-0" />
            <div className="space-y-1.5 flex-1">
              <div className="h-3 w-24 bg-slate-700 rounded animate-pulse" />
              <div className="h-2.5 w-28 bg-slate-800 rounded animate-pulse" />
            </div>
          </div>
          <div className="h-7 w-full bg-slate-800/80 rounded animate-pulse" />
        </div>
      </aside>

      {/* Main Content Area */}
      <div className="flex-1 min-w-0 flex flex-col">
        {/* TopBar skeleton matching h-14 */}
        <header className="h-14 bg-white dark:bg-[#0F1623] border-b border-[rgba(15,23,42,0.08)] dark:border-[#1E293B] px-4 lg:px-6 flex items-center justify-between gap-4 shrink-0">
          <div className="flex items-center gap-3">
            <div className="h-5 w-40 bg-slate-200 dark:bg-[#161F30] rounded animate-pulse" />
            <div className="hidden md:block h-7 w-32 bg-[#F1F5F9] dark:bg-[#161F30] border border-[rgba(15,23,42,0.08)] dark:border-[#1E293B] rounded-lg animate-pulse" />
          </div>
          <div className="flex items-center gap-2.5">
            <div className="hidden sm:block h-9 w-52 bg-[#F1F5F9] dark:bg-[#161F30] rounded-lg animate-pulse" />
            <div className="h-9 w-24 bg-[#F1F5F9] dark:bg-[#161F30] rounded-lg animate-pulse" />
            <div className="h-9 w-24 bg-blue-100 dark:bg-blue-950/50 rounded-lg animate-pulse" />
          </div>
        </header>

        {/* Dashboard Body Skeleton */}
        <main className="flex-1 p-4 lg:p-6 max-w-[1600px] w-full mx-auto space-y-6">
          {/* 4 KPI Cards */}
          <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
            {[1, 2, 3, 4].map((idx) => (
              <div
                key={idx}
                className="studio-card p-5 space-y-3"
              >
                <div className="flex items-center justify-between">
                  <div className="h-3.5 w-24 bg-slate-200 dark:bg-[#161F30] rounded animate-pulse" />
                  <div className="h-4 w-4 bg-slate-100 dark:bg-[#1E293B] rounded animate-pulse" />
                </div>
                <div className="h-7 w-28 bg-slate-200 dark:bg-[#161F30] rounded animate-pulse" />
                <div className="h-3 w-36 bg-slate-100 dark:bg-[#1E293B] rounded animate-pulse" />
              </div>
            ))}
          </div>

          {/* Main 2-column Workspace Grid */}
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
            <div className="lg:col-span-7 bg-white dark:bg-[#0F1623] border border-slate-200 dark:border-[#1E293B] rounded-xl p-5 space-y-4">
              <div className="flex items-center justify-between">
                <div className="h-4 w-36 bg-slate-200 dark:bg-[#161F30] rounded animate-pulse" />
                <div className="h-3 w-20 bg-slate-100 dark:bg-[#1E293B] rounded animate-pulse" />
              </div>
              <div className="space-y-3 pt-2">
                {[1, 2, 3, 4, 5].map((row) => (
                  <div
                    key={row}
                    className="h-11 bg-slate-50 dark:bg-[#161F30] border border-slate-100 dark:border-[#1E293B] rounded-lg px-3 flex items-center justify-between animate-pulse"
                  >
                    <div className="h-3 w-44 bg-slate-200 dark:bg-[#1E293B] rounded" />
                    <div className="h-3 w-20 bg-slate-200 dark:bg-[#1E293B] rounded" />
                  </div>
                ))}
              </div>
            </div>

            <div className="lg:col-span-5 bg-white dark:bg-[#0F1623] border border-slate-200 dark:border-[#1E293B] rounded-xl p-5 space-y-4">
              <div className="flex items-center justify-between">
                <div className="h-4 w-32 bg-slate-200 dark:bg-[#161F30] rounded animate-pulse" />
                <div className="h-3 w-16 bg-slate-100 dark:bg-[#1E293B] rounded animate-pulse" />
              </div>
              <div className="space-y-3 pt-2">
                {[1, 2, 3, 4].map((row) => (
                  <div
                    key={row}
                    className="h-14 bg-slate-50 dark:bg-[#161F30] border border-slate-100 dark:border-[#1E293B] rounded-lg p-3 space-y-2 animate-pulse"
                  >
                    <div className="h-3 w-36 bg-slate-200 dark:bg-[#1E293B] rounded" />
                    <div className="h-2.5 w-24 bg-slate-100 dark:bg-[#1E293B] rounded" />
                  </div>
                ))}
              </div>
            </div>
          </div>
        </main>
      </div>
    </div>
  );
};
