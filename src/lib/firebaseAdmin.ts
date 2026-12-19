import { App, cert, getApp, getApps, initializeApp, ServiceAccount } from 'firebase-admin/app';
import { Auth, getAuth } from 'firebase-admin/auth';
import { Firestore, getFirestore } from 'firebase-admin/firestore';
import { getFirebaseServerConfig } from './firebaseServerConfig.ts';

function normalizePrivateKey(rawKey: string | undefined): string {
  if (!rawKey) return '';
  let trimmed = rawKey.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    trimmed = trimmed.slice(1, -1);
  }
  return trimmed.replace(/\\n/g, '\n').trim();
}

export function resolveFirebaseAdminCredentialConfig(
  env: Record<string, string | undefined> = process.env
): {
  projectId: string;
  firestoreDatabaseId: string;
  serviceAccount: ServiceAccount | null;
} {
  const serverCfg = getFirebaseServerConfig(env);
  const rawJson = env.FIREBASE_SERVICE_ACCOUNT_JSON?.trim();
  if (rawJson) {
    const parsed = JSON.parse(rawJson) as ServiceAccount & {
      project_id?: string;
      client_email?: string;
      private_key?: string;
    };
    const projectId = serverCfg.projectId || parsed.projectId || parsed.project_id || '';
    return {
      projectId,
      firestoreDatabaseId: serverCfg.firestoreDatabaseId,
      serviceAccount: parsed,
    };
  }

  const clientEmail = (env.FIREBASE_CLIENT_EMAIL || '').trim();
  const privateKey = normalizePrivateKey(env.FIREBASE_PRIVATE_KEY);
  const projectId = serverCfg.projectId;

  if (clientEmail && privateKey) {
    return {
      projectId,
      firestoreDatabaseId: serverCfg.firestoreDatabaseId,
      serviceAccount: {
        projectId: projectId || undefined,
        clientEmail,
        privateKey,
      },
    };
  }

  return {
    projectId,
    firestoreDatabaseId: serverCfg.firestoreDatabaseId,
    serviceAccount: null,
  };
}

export function getFirebaseAdminApp(
  env: Record<string, string | undefined> = process.env
): App {
  if (getApps().length > 0) {
    return getApp();
  }
  const resolved = resolveFirebaseAdminCredentialConfig(env);
  if (resolved.serviceAccount) {
    return initializeApp({
      credential: cert(resolved.serviceAccount),
      ...(resolved.projectId ? { projectId: resolved.projectId } : {}),
    });
  }
  return initializeApp(resolved.projectId ? { projectId: resolved.projectId } : undefined);
}

export function getFirebaseAdminAuth(
  env: Record<string, string | undefined> = process.env
): Auth {
  return getAuth(getFirebaseAdminApp(env));
}

export function getFirebaseAdminFirestore(
  env: Record<string, string | undefined> = process.env
): Firestore {
  const { firestoreDatabaseId } = getFirebaseServerConfig(env);
  const app = getFirebaseAdminApp(env);
  if (!firestoreDatabaseId || firestoreDatabaseId === '(default)') {
    return getFirestore(app);
  }
  return getFirestore(app, firestoreDatabaseId);
}

export function hasFirebaseAdminCredentials(
  env: Record<string, string | undefined> = process.env
): boolean {
  if ((env.FIREBASE_SERVICE_ACCOUNT_JSON || '').trim()) return true;
  if ((env.FIREBASE_CLIENT_EMAIL || '').trim() && (env.FIREBASE_PRIVATE_KEY || '').trim()) return true;
  if ((env.GOOGLE_APPLICATION_CREDENTIALS || '').trim()) return true;
  return false;
}

