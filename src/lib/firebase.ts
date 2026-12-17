import { FirebaseApp, initializeApp } from 'firebase/app';
import { Auth, GoogleAuthProvider, OAuthProvider, getAuth } from 'firebase/auth';
import {
  Firestore,
  getFirestore,
  initializeFirestore,
  persistentLocalCache,
  persistentMultipleTabManager,
} from 'firebase/firestore';
import {
  getFirebaseClientConfig,
  hasRequiredFirebaseClientConfig,
} from './firebaseClientConfig';

const firebaseConfig = getFirebaseClientConfig();
export const isFirebaseConfigured = hasRequiredFirebaseClientConfig(firebaseConfig);

const app: FirebaseApp | null = isFirebaseConfigured ? initializeApp(firebaseConfig) : null;
const FIRESTORE_DATABASE_ID = firebaseConfig.firestoreDatabaseId;

function createFirestoreInstance(): Firestore {
  if (!app) {
    return null as unknown as Firestore;
  }
  try {
    return initializeFirestore(
      app,
      {
        experimentalAutoDetectLongPolling: true,
        localCache: persistentLocalCache({
          tabManager: persistentMultipleTabManager(),
        }),
      },
      FIRESTORE_DATABASE_ID
    );
  } catch {
    try {
      return initializeFirestore(
        app,
        {
          experimentalAutoDetectLongPolling: true,
        },
        FIRESTORE_DATABASE_ID
      );
    } catch {
      return getFirestore(app, FIRESTORE_DATABASE_ID);
    }
  }
}

export const db: Firestore = createFirestoreInstance();
export const auth: Auth = app ? getAuth(app) : (null as unknown as Auth);
export const googleProvider = new GoogleAuthProvider();
export const microsoftProvider = new OAuthProvider('microsoft.com');
microsoftProvider.setCustomParameters({ prompt: 'select_account' });

export const GOOGLE_DRIVE_BYOS_SCOPES = [
  'https://www.googleapis.com/auth/drive.file',
] as const;

export const GOOGLE_GMAIL_SCOPES = [
  'https://www.googleapis.com/auth/gmail.send',
  'https://www.googleapis.com/auth/gmail.readonly',
] as const;

/** @deprecated Prefer GOOGLE_DRIVE_BYOS_SCOPES for storage or GOOGLE_GMAIL_SCOPES for email actions */
export const GOOGLE_WORKSPACE_SCOPES = [
  ...GOOGLE_DRIVE_BYOS_SCOPES,
  ...GOOGLE_GMAIL_SCOPES,
] as const;

export function createGoogleDriveByosProvider(): GoogleAuthProvider {
  const provider = new GoogleAuthProvider();
  for (const scope of GOOGLE_DRIVE_BYOS_SCOPES) {
    provider.addScope(scope);
  }
  provider.setCustomParameters({
    include_granted_scopes: 'true',
    prompt: 'consent',
  });
  return provider;
}

export function createGoogleGmailProvider(): GoogleAuthProvider {
  const provider = new GoogleAuthProvider();
  for (const scope of GOOGLE_GMAIL_SCOPES) {
    provider.addScope(scope);
  }
  provider.setCustomParameters({
    include_granted_scopes: 'true',
    prompt: 'consent',
  });
  return provider;
}

export function createGoogleWorkspaceProvider(): GoogleAuthProvider {
  return createGoogleDriveByosProvider();
}

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
    providerInfo?: {
      providerId?: string | null;
      email?: string | null;
    }[];
  };
}

export function handleFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null
): never {
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: auth.currentUser?.uid,
      email: auth.currentUser?.email,
      emailVerified: auth.currentUser?.emailVerified,
      isAnonymous: auth.currentUser?.isAnonymous,
      tenantId: auth.currentUser?.tenantId,
      providerInfo:
        auth.currentUser?.providerData?.map((provider) => ({
          providerId: provider.providerId,
          email: provider.email,
        })) || [],
    },
    operationType,
    path,
  };
  console.error('Firestore Error: ', JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}
