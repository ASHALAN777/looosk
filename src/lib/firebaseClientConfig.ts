export interface FirebaseClientConfig {
  apiKey: string;
  authDomain: string;
  projectId: string;
  storageBucket: string;
  messagingSenderId: string;
  appId: string;
  measurementId?: string;
  firestoreDatabaseId: string;
}

export const DEFAULT_FIRESTORE_DATABASE_ID = 'ai-studio-77d91966-e609-47d7-b3c0-d7cc09e0e0cc';

function cleanEnvValue(val: unknown): string {
  if (typeof val !== 'string') return '';
  let trimmed = val.trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    trimmed = trimmed.slice(1, -1).trim();
  }
  if (!trimmed || trimmed === 'undefined' || trimmed === 'null') return '';
  return trimmed;
}

function readDomRuntimeFirebaseConfig(): Record<string, unknown> {
  if (typeof document === 'undefined') return {};
  try {
    const el = document.getElementById('__veylo_runtime_config__');
    if (!el || !el.textContent) return {};
    const parsed = JSON.parse(el.textContent) as { firebase?: Record<string, unknown> } | null;
    if (parsed && parsed.firebase && typeof parsed.firebase === 'object') {
      return parsed.firebase;
    }
    return {};
  } catch {
    return {};
  }
}

export function getFirebaseClientConfig(
  envOverride?: Record<string, unknown>
): FirebaseClientConfig {
  const staticMetaEnv: Record<string, unknown> | null = envOverride
    ? null
    : {
        VITE_FIREBASE_PROJECT_ID: import.meta.env?.VITE_FIREBASE_PROJECT_ID,
        VITE_FIREBASE_API_KEY: import.meta.env?.VITE_FIREBASE_API_KEY,
        VITE_FIREBASE_AUTH_DOMAIN: import.meta.env?.VITE_FIREBASE_AUTH_DOMAIN,
        VITE_FIREBASE_STORAGE_BUCKET: import.meta.env?.VITE_FIREBASE_STORAGE_BUCKET,
        VITE_FIREBASE_MESSAGING_SENDER_ID: import.meta.env?.VITE_FIREBASE_MESSAGING_SENDER_ID,
        VITE_FIREBASE_APP_ID: import.meta.env?.VITE_FIREBASE_APP_ID,
        VITE_FIREBASE_MEASUREMENT_ID: import.meta.env?.VITE_FIREBASE_MEASUREMENT_ID,
        VITE_FIREBASE_DATABASE_ID: import.meta.env?.VITE_FIREBASE_DATABASE_ID,
      };
  const runtimeDom = envOverride ? {} : readDomRuntimeFirebaseConfig();
  const env = envOverride ?? staticMetaEnv ?? {};

  const readField = (viteKey: string, runtimeKey: string): string =>
    cleanEnvValue(env[viteKey]) || cleanEnvValue(runtimeDom[runtimeKey]);

  const projectId = readField('VITE_FIREBASE_PROJECT_ID', 'projectId');
  const apiKey = readField('VITE_FIREBASE_API_KEY', 'apiKey');
  const authDomain =
    readField('VITE_FIREBASE_AUTH_DOMAIN', 'authDomain') ||
    (projectId ? `${projectId}.firebaseapp.com` : '');
  const storageBucket =
    readField('VITE_FIREBASE_STORAGE_BUCKET', 'storageBucket') ||
    (projectId ? `${projectId}.firebasestorage.app` : '');
  const messagingSenderId = readField('VITE_FIREBASE_MESSAGING_SENDER_ID', 'messagingSenderId');
  const appId = readField('VITE_FIREBASE_APP_ID', 'appId');
  const measurementId = readField('VITE_FIREBASE_MEASUREMENT_ID', 'measurementId');
  const firestoreDatabaseId =
    readField('VITE_FIREBASE_DATABASE_ID', 'firestoreDatabaseId') ||
    DEFAULT_FIRESTORE_DATABASE_ID;

  return {
    apiKey,
    authDomain,
    projectId,
    storageBucket,
    messagingSenderId,
    appId,
    ...(measurementId ? { measurementId } : {}),
    firestoreDatabaseId,
  };
}

export function hasRequiredFirebaseClientConfig(config: FirebaseClientConfig): boolean {
  return Boolean(
    cleanEnvValue(config.apiKey) &&
      cleanEnvValue(config.projectId) &&
      cleanEnvValue(config.appId)
  );
}
