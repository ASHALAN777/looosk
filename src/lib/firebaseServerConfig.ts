export interface FirebaseServerConfig {
  projectId: string;
  apiKey: string;
  appId: string;
  authDomain: string;
  storageBucket: string;
  messagingSenderId: string;
  measurementId?: string;
  firestoreDatabaseId: string;
}

export const DEFAULT_FIRESTORE_DATABASE_ID = 'ai-studio-77d91966-e609-47d7-b3c0-d7cc09e0e0cc';

function firstNonEmpty(...values: Array<string | undefined>): string {
  for (const val of values) {
    if (typeof val === 'string') {
      const trimmed = val.trim();
      if (trimmed) return trimmed;
    }
  }
  return '';
}

export function getFirebaseServerConfig(
  env: Record<string, string | undefined> = process.env
): FirebaseServerConfig {
  const projectId = firstNonEmpty(
    env.FIREBASE_PROJECT_ID,
    env.VITE_FIREBASE_PROJECT_ID,
    env.GOOGLE_CLOUD_PROJECT,
    env.GCLOUD_PROJECT
  );

  const apiKey = firstNonEmpty(env.FIREBASE_API_KEY, env.VITE_FIREBASE_API_KEY);

  const appId = firstNonEmpty(env.FIREBASE_APP_ID, env.VITE_FIREBASE_APP_ID);

  const authDomain = firstNonEmpty(
    env.FIREBASE_AUTH_DOMAIN,
    env.VITE_FIREBASE_AUTH_DOMAIN,
    projectId ? `${projectId}.firebaseapp.com` : ''
  );

  const storageBucket = firstNonEmpty(
    env.FIREBASE_STORAGE_BUCKET,
    env.VITE_FIREBASE_STORAGE_BUCKET,
    projectId ? `${projectId}.firebasestorage.app` : ''
  );

  const messagingSenderId = firstNonEmpty(
    env.FIREBASE_MESSAGING_SENDER_ID,
    env.VITE_FIREBASE_MESSAGING_SENDER_ID
  );

  const measurementId = firstNonEmpty(
    env.FIREBASE_MEASUREMENT_ID,
    env.VITE_FIREBASE_MEASUREMENT_ID
  );

  const firestoreDatabaseId = firstNonEmpty(
    env.FIRESTORE_DATABASE_ID,
    env.VITE_FIREBASE_DATABASE_ID,
    DEFAULT_FIRESTORE_DATABASE_ID
  );

  return {
    projectId,
    apiKey,
    appId,
    authDomain,
    storageBucket,
    messagingSenderId,
    measurementId: measurementId || undefined,
    firestoreDatabaseId,
  };
}
