import { useEffect, useState } from 'react';

let sessionByokApiKey = '';
const listeners = new Set<() => void>();

function notifyListeners(): void {
  for (const listener of listeners) {
    try {
      listener();
    } catch {
      // Ignore subscriber errors
    }
  }
}

export function getByokApiKey(): string {
  return sessionByokApiKey;
}

export function hasByokApiKey(): boolean {
  return sessionByokApiKey.trim().length > 0;
}

export function setByokApiKey(rawKey: string): void {
  const cleaned = rawKey.trim();
  if (cleaned === sessionByokApiKey) return;
  sessionByokApiKey = cleaned;
  notifyListeners();
}

export function clearByokApiKey(): void {
  if (!sessionByokApiKey) return;
  sessionByokApiKey = '';
  notifyListeners();
}

export function subscribeByokApiKey(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useByokApiKey(): {
  apiKey: string;
  hasKey: boolean;
  setKey: (nextKey: string) => void;
  clearKey: () => void;
} {
  const [apiKey, setApiKeyState] = useState<string>(() => getByokApiKey());

  useEffect(() => {
    setApiKeyState(getByokApiKey());
    return subscribeByokApiKey(() => {
      setApiKeyState(getByokApiKey());
    });
  }, []);

  return {
    apiKey,
    hasKey: apiKey.trim().length > 0,
    setKey: setByokApiKey,
    clearKey: clearByokApiKey,
  };
}
