import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';
import { AuthGate } from './components/auth/AuthGate';
import { ErrorBoundary } from './components/ui/ErrorBoundary';
import './index.css';
import { installNumberInputGuard } from './utils/numberInputGuard';
// Number inputs never step on the mouse wheel or ArrowUp/ArrowDown.
if (typeof window !== 'undefined') installNumberInputGuard(window);

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <ErrorBoundary>
      <AuthGate>
        <App />
      </AuthGate>
    </ErrorBoundary>
  </React.StrictMode>
);
