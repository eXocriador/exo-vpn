import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';
import { ErrorBoundary } from './components/ErrorBoundary';
import { I18nProvider } from './i18n';
import { watchTheme } from './lib/theme';
import './index.css';

// Follows the device's light/dark while no theme is chosen (public/theme.js painted the first frame).
watchTheme();

// The boundary wraps the provider, not the other way round: a fault in the
// language context should still land on the fallback screen rather than a
// blank page.
ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <ErrorBoundary>
      <I18nProvider>
        <App />
      </I18nProvider>
    </ErrorBoundary>
  </React.StrictMode>
);
