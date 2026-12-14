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

function readEnvString(env: Record<string, unknown>, key: string): string {
  const val = env[key];
  return typeof val === 'string' ? val.trim() : '';
}

export function getFirebaseClientConfig(
  envOverride?: Record<string, unknown>
): FirebaseClientConfig {
  const env = envOverride ?? ((import.meta.env ?? {}) as Record<string, unknown>);

  const projectId = readEnvString(env, 'VITE_FIREBASE_PROJECT_ID');
  const apiKey = readEnvString(env, 'VITE_FIREBASE_API_KEY');
  const authDomain =
    readEnvString(env, 'VITE_FIREBASE_AUTH_DOMAIN') ||
    (projectId ? `${projectId}.firebaseapp.com` : '');
  const storageBucket =
    readEnvString(env, 'VITE_FIREBASE_STORAGE_BUCKET') ||
    (projectId ? `${projectId}.firebasestorage.app` : '');
  const messagingSenderId = readEnvString(env, 'VITE_FIREBASE_MESSAGING_SENDER_ID');
  const appId = readEnvString(env, 'VITE_FIREBASE_APP_ID');
  const measurementId = readEnvString(env, 'VITE_FIREBASE_MEASUREMENT_ID');
  const firestoreDatabaseId =
    readEnvString(env, 'VITE_FIREBASE_DATABASE_ID') || DEFAULT_FIRESTORE_DATABASE_ID;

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
  return Boolean(config.apiKey && config.projectId && config.appId);
}
