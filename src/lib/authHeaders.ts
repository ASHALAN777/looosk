import { getByokApiKey } from './byokKeyMemory';

type TokenResolver = () => Promise<string | null>;

let activeWorkspaceIdRef: string | null = null;
let tokenResolverRef: TokenResolver | null = null;

export function setClientAuthContext(params: {
  workspaceId: string | null;
  getToken: TokenResolver | null;
}): void {
  activeWorkspaceIdRef = params.workspaceId;
  tokenResolverRef = params.getToken;
}

export function getActiveWorkspaceHeaderId(): string | null {
  return activeWorkspaceIdRef;
}

export async function getAuthRequestHeaders(
  extraHeaders: Record<string, string> = {}
): Promise<Record<string, string>> {
  const headers: Record<string, string> = { ...extraHeaders };
  if (activeWorkspaceIdRef) {
    headers['X-Workspace-Id'] = activeWorkspaceIdRef;
  }
  if (tokenResolverRef) {
    try {
      const token = await tokenResolverRef();
      if (token) {
        headers.Authorization = `Bearer ${token}`;
      }
    } catch {
      // Non-fatal if token cannot be refreshed
    }
  }
  return headers;
}

export async function getAiAuthRequestHeaders(
  extraHeaders: Record<string, string> = {}
): Promise<Record<string, string>> {
  const headers = await getAuthRequestHeaders(extraHeaders);
  const byokKey = getByokApiKey().trim();
  if (byokKey) {
    headers['X-BYOK-API-Key'] = byokKey;
  }
  return headers;
}
