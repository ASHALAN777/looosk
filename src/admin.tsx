import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { AdminConsole } from './components/AdminConsole';
import { ErrorBoundary } from './components/ErrorBoundary';
import './index.css';

createRoot(document.getElementById('admin-root')!).render(
  <StrictMode>
    <ErrorBoundary>
      <AdminConsole />
    </ErrorBoundary>
  </StrictMode>
);
