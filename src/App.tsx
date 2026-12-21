import { Suspense } from 'react';
import { ErrorBoundary } from './components/ErrorBoundary';
import { WorkspaceSkeleton } from './components/WorkspaceSkeleton';
import { lazyWithRetry } from './utils/lazyWithRetry';

const CrmWorkspace = lazyWithRetry(() =>
  import('./components/CrmWorkspace').then((m) => ({ default: m.CrmWorkspace }))
);
const PublicFormPage = lazyWithRetry(() =>
  import('./components/PublicFormPage').then((m) => ({ default: m.PublicFormPage }))
);
const PublicQuotePage = lazyWithRetry(() =>
  import('./components/PublicQuotePage').then((m) => ({ default: m.PublicQuotePage }))
);
const PublicSchedulerPage = lazyWithRetry(() =>
  import('./components/PublicSchedulerPage').then((m) => ({ default: m.PublicSchedulerPage }))
);

function parsePublicFormRoute(): { workspaceId: string; formId: string } | null {
  if (typeof window === 'undefined') return null;
  const match = window.location.pathname.match(
    /^\/f\/([a-zA-Z0-9_-]{1,128})\/([a-zA-Z0-9_-]{1,128})\/?$/
  );
  if (!match) return null;
  return {
    workspaceId: decodeURIComponent(match[1]),
    formId: decodeURIComponent(match[2]),
  };
}

function parsePublicQuoteRoute(): { workspaceId: string; token: string } | null {
  if (typeof window === 'undefined') return null;
  const match = window.location.pathname.match(
    /^\/q\/([a-zA-Z0-9_-]{1,128})\/([a-zA-Z0-9_-]{1,128})\/?$/
  );
  if (!match) return null;
  return {
    workspaceId: decodeURIComponent(match[1]),
    token: decodeURIComponent(match[2]),
  };
}

function parsePublicSchedulerRoute(): { mode: 'book' | 'manage'; token: string } | null {
  if (typeof window === 'undefined') return null;
  const bookMatch = window.location.pathname.match(/^\/book\/([a-zA-Z0-9_-]{1,160})\/?$/);
  if (bookMatch) {
    return { mode: 'book', token: decodeURIComponent(bookMatch[1]) };
  }
  const manageMatch = window.location.pathname.match(
    /^\/booking\/manage\/([a-zA-Z0-9_-]{1,160})\/?$/
  );
  if (manageMatch) {
    return { mode: 'manage', token: decodeURIComponent(manageMatch[1]) };
  }
  return null;
}

export default function App() {
  const publicFormRoute = parsePublicFormRoute();
  const publicQuoteRoute = parsePublicQuoteRoute();
  const publicSchedulerRoute = parsePublicSchedulerRoute();

  return (
    <ErrorBoundary>
      <Suspense fallback={<WorkspaceSkeleton />}>
        {publicQuoteRoute ? (
          <PublicQuotePage
            workspaceId={publicQuoteRoute.workspaceId}
            token={publicQuoteRoute.token}
          />
        ) : publicFormRoute ? (
          <PublicFormPage
            workspaceId={publicFormRoute.workspaceId}
            formId={publicFormRoute.formId}
          />
        ) : publicSchedulerRoute ? (
          <PublicSchedulerPage
            mode={publicSchedulerRoute.mode}
            token={publicSchedulerRoute.token}
          />
        ) : (
          <CrmWorkspace />
        )}
      </Suspense>
    </ErrorBoundary>
  );
}
