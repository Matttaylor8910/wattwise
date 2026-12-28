import { useSyncExternalStore } from 'react';

interface InstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
}

interface PwaState {
  /** A new version took over while this page was open. */
  updated: boolean;
  /** Android and desktop: the browser is willing to install. */
  canInstall: boolean;
  installed: boolean;
}

let state: PwaState = { updated: false, canInstall: false, installed: false };
let deferred: InstallPromptEvent | null = null;
const listeners = new Set<() => void>();
const set = (patch: Partial<PwaState>) => {
  state = { ...state, ...patch };
  listeners.forEach((l) => l());
};

export function usePwa(): PwaState {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => state,
  );
}

export async function promptInstall(): Promise<boolean> {
  if (!deferred) return false;
  await deferred.prompt();
  const { outcome } = await deferred.userChoice;
  deferred = null;
  set({ canInstall: false });
  return outcome === 'accepted';
}

let navigate: ((url: string) => void) | null = null;
/** Lets a tapped notification move the open app with the router instead of reloading it. */
export function onNotificationNavigate(fn: (url: string) => void): () => void {
  navigate = fn;
  return () => {
    if (navigate === fn) navigate = null;
  };
}

export function initPwa(): void {
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferred = e as InstallPromptEvent;
    set({ canInstall: true });
  });
  window.addEventListener('appinstalled', () => {
    deferred = null;
    set({ canInstall: false, installed: true });
  });

  if (!('serviceWorker' in navigator)) return;
  const sw = navigator.serviceWorker;
  // If a worker already controls the page, a later change of controller means a new version is live.
  const hadController = !!sw.controller;
  sw.addEventListener('controllerchange', () => {
    if (hadController) set({ updated: true });
  });
  sw.addEventListener('message', (e: MessageEvent) => {
    const data = e.data as { type?: string; url?: string } | null;
    if (data?.type === 'navigate' && data.url) {
      if (navigate) navigate(data.url);
      else window.location.assign(data.url);
    }
  });
  const register = () => {
    sw.register('/sw.js').then((reg) => {
      // An installed app can stay open for days: look for a new version whenever it comes back to the front.
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') void reg.update().catch(() => undefined);
      });
    }, (e) => console.warn('service worker registration failed', e));
  };
  // Register after first paint has had its chance, or at once if the page has already loaded.
  if (document.readyState === 'complete') register();
  else window.addEventListener('load', register, { once: true });
}
