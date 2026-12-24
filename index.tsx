
import React from 'react';
import ReactDOM from 'react-dom/client';
import { ToastProvider } from './components/Toast';
import './index.css';

import { testTables } from './lib/browserDatabaseMode';

const receiptMatch = window.location.pathname.replace(/\/+$/, '').match(/^\/receipt\/([0-9a-f-]{36})$/i);
const App = React.lazy(() => import('./App'));
const EReceiptPage = React.lazy(() => import('./pages/EReceiptPage'));

const rootElement = document.getElementById('root');
if (!rootElement) {
  throw new Error("Could not find root element to mount to");
}

const QuickServeLoader = ({ label = 'Preparing your workspace' }: { label?: string }) => (
  <div className="qs-shell-loader" role="status" aria-label="Loading QuickServe">
    <div className="qs-shell-loader-inner">
      <div className="qs-shell-loader-mark">
        <img
          src="/LOGO/9.png"
          alt="QuickServe"
          className="qs-shell-loader-logo dark:hidden"
          onError={(event) => {
            event.currentTarget.src = `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="180" height="48"><text x="0" y="34" font-family="Arial,sans-serif" font-size="28" font-weight="900" fill="%23f97316">QuickServe</text></svg>')}`;
          }}
        />
        <img
          src="/LOGO/9-dark.png"
          alt="QuickServe"
          className="qs-shell-loader-logo hidden dark:block"
          onError={(event) => {
            event.currentTarget.src = `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="180" height="48"><text x="0" y="34" font-family="Arial,sans-serif" font-size="28" font-weight="900" fill="%23f97316">QuickServe</text></svg>')}`;
          }}
        />
      </div>
      <div className="qs-shell-loader-track" aria-hidden="true" />
      <p className="qs-shell-loader-label">{label}</p>
    </div>
  </div>
);

const root = ReactDOM.createRoot(rootElement);
root.render(
  <React.Suspense fallback={<QuickServeLoader />}>
    {testTables && (
      <div className="pointer-events-none fixed bottom-1 left-1/2 -translate-x-1/2 rounded bg-amber-300 px-3 py-1 text-xs font-bold text-slate-950" style={{zIndex:2147483647}}>
        UAT &middot; Test data only &middot; Sandbox payments
      </div>
    )}
    {receiptMatch ? (
      <EReceiptPage token={receiptMatch[1]} />
    ) : (
      <ToastProvider><App /></ToastProvider>
    )}
  </React.Suspense>
);

const APP_SHELL_RECOVERY_KEY = 'qs_app_shell_recovery_reload';

const getAssetStylesheetLinks = (): HTMLLinkElement[] => (
  Array.from(document.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"][href*="/assets/"]'))
);

const hasLoadedAssetStylesheet = (): boolean => {
  const assetLinks = getAssetStylesheetLinks();
  if (assetLinks.length === 0) return true;

  return assetLinks.some((link) => {
    if (!link.sheet) return false;

    try {
      void link.sheet.cssRules;
      return true;
    } catch {
      return true;
    }
  });
};

const clearQuickServeCaches = async (): Promise<void> => {
  if (!('caches' in window)) return;

  const cacheNames = await caches.keys();
  await Promise.all(
    cacheNames
      .filter((cacheName) => cacheName.startsWith('quickserve-'))
      .map((cacheName) => caches.delete(cacheName))
  );
};

const updateServiceWorkers = async (): Promise<void> => {
  if (!('serviceWorker' in navigator)) return;

  const registrations = await navigator.serviceWorker.getRegistrations();
  await Promise.all(registrations.map((registration) => registration.update()));
};

const recoverFromMissingStylesheet = () => {
  if (hasLoadedAssetStylesheet()) {
    sessionStorage.removeItem(APP_SHELL_RECOVERY_KEY);
    return;
  }

  if (sessionStorage.getItem(APP_SHELL_RECOVERY_KEY) === '1') return;

  sessionStorage.setItem(APP_SHELL_RECOVERY_KEY, '1');
  Promise.all([
    clearQuickServeCaches().catch(() => undefined),
    updateServiceWorkers().catch(() => undefined),
  ]).finally(() => {
    window.location.reload();
  });
};

window.addEventListener('load', () => {
  window.setTimeout(recoverFromMissingStylesheet, 1200);
});

window.addEventListener('pageshow', () => {
  window.setTimeout(recoverFromMissingStylesheet, 1200);
});

// Register Service Worker for PWA support
if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js')
      .then((registration) => {
        registration.update().catch(() => undefined);

        const cachePwaShell = () => {
          const worker = registration.active || navigator.serviceWorker.controller;
          worker?.postMessage({ type: 'PRECACHE_BASIC_PWA' });
        };

        if (registration.active) {
          cachePwaShell();
        }

        navigator.serviceWorker.ready.then(cachePwaShell).catch(() => undefined);
      })
      .catch((err) => {
        console.log('SW registration failed: ', err);
      });
  });
}
