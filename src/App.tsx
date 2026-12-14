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

export default function App() {
  const publicFormRoute = parsePublicFormRoute();

  return (
    <ErrorBoundary>
      <Suspense fallback={<WorkspaceSkeleton />}>
        {publicFormRoute ? (
          <PublicFormPage
            workspaceId={publicFormRoute.workspaceId}
            formId={publicFormRoute.formId}
          />
        ) : (
          <CrmWorkspace />
        )}
      </Suspense>
    </ErrorBoundary>
  );
}
