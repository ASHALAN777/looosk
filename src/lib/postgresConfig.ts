export type PostgresSslMode = 'disable' | 'require' | 'verify-full' | 'no-verify';

export interface PostgresPoolSettings {
  minConnections: number;
  maxConnections: number;
  idleTimeoutMs: number;
  connectionTimeoutMs: number;
  statementTimeoutMs: number;
  queryTimeoutMs: number;
  sslMode: PostgresSslMode;
}

export interface ParsedPostgresConfig {
  configured: boolean;
  connectionString: string;
  host: string;
  port: number;
  database: string;
  user: string;
  sanitizedUrl: string;
  pool: PostgresPoolSettings;
}

export interface SanitizedPostgresConfigSummary {
  configured: boolean;
  host: string | null;
  port: number | null;
  database: string | null;
  sanitizedUrl: string | null;
  pool: PostgresPoolSettings;
}

export class PostgresConfigurationError extends Error {
  readonly code = 'POSTGRES_CONFIG_ERROR';

  constructor(message: string) {
    super(message);
    this.name = 'PostgresConfigurationError';
  }
}

const DEFAULT_PG_POOL_SETTINGS: PostgresPoolSettings = {
  minConnections: 2,
  maxConnections: 20,
  idleTimeoutMs: 30_000,
  connectionTimeoutMs: 5_000,
  statementTimeoutMs: 15_000,
  queryTimeoutMs: 15_000,
  sslMode: 'disable',
};

function parseBoundedInt(
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number
): number {
  if (!raw || !raw.trim()) return fallback;
  const parsed = Number(raw.trim());
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(max, Math.round(parsed)));
}

export function isLocalOrPrivatePostgresHost(hostname: string): boolean {
  const host = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return true;
  if (
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host === '::1' ||
    host === 'postgres' ||
    host === 'db' ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    return true;
  }
  return false;
}

function parseSslMode(raw: string | undefined, parsedUrl: URL | null): PostgresSslMode {
  const fromQuery = parsedUrl?.searchParams.get('sslmode')?.trim().toLowerCase();
  const candidate = (raw?.trim().toLowerCase() || fromQuery || '').trim();
  if (candidate === 'disable') return 'disable';
  if (candidate === 'require' || candidate === 'prefer') return 'require';
  if (candidate === 'verify-full' || candidate === 'verify-ca') return 'verify-full';
  if (candidate === 'no-verify' || candidate === 'allow') return 'no-verify';
  if (parsedUrl?.hostname && !isLocalOrPrivatePostgresHost(parsedUrl.hostname)) {
    return 'require';
  }
  return 'disable';
}

export function stripSslModeFromConnectionString(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl.trim());
    parsed.searchParams.delete('sslmode');
    parsed.searchParams.delete('uselibpqcompat');
    return parsed.toString();
  } catch {
    return rawUrl.trim();
  }
}

export function redactPostgresUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl.trim());
    const protocol = parsed.protocol || 'postgresql:';
    const host = parsed.hostname || 'unknown';
    const port = parsed.port ? `:${parsed.port}` : '';
    const dbName = parsed.pathname && parsed.pathname !== '/' ? parsed.pathname : '';
    const authMarker = parsed.password || parsed.username ? '***@' : '';
    const sslMode = parsed.searchParams.get('sslmode');
    const qs = sslMode ? `?sslmode=${encodeURIComponent(sslMode)}` : '';
    return `${protocol}//${authMarker}${host}${port}${dbName}${qs}`;
  } catch {
    return '[REDACTED_INVALID_DATABASE_URL]';
  }
}

export function parseDatabaseUrl(
  rawUrl: string | undefined,
  poolOverrides: Partial<PostgresPoolSettings> = {},
  envSslMode?: string
): ParsedPostgresConfig {
  const minConnections = Math.max(
    0,
    Math.min(32, poolOverrides.minConnections ?? DEFAULT_PG_POOL_SETTINGS.minConnections)
  );
  const maxConnections = Math.max(
    Math.max(1, minConnections),
    Math.min(100, poolOverrides.maxConnections ?? DEFAULT_PG_POOL_SETTINGS.maxConnections)
  );

  let trimmed = rawUrl?.trim() || '';
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    trimmed = trimmed.slice(1, -1).trim();
  }
  if (/^DATABASE_URL\s*=/i.test(trimmed)) {
    trimmed = trimmed.replace(/^DATABASE_URL\s*=\s*/i, '').trim();
    if (
      (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'"))
    ) {
      trimmed = trimmed.slice(1, -1).trim();
    }
  }

  const basePool: PostgresPoolSettings = {
    minConnections,
    maxConnections,
    idleTimeoutMs: Math.max(
      1_000,
      Math.min(300_000, poolOverrides.idleTimeoutMs ?? DEFAULT_PG_POOL_SETTINGS.idleTimeoutMs)
    ),
    connectionTimeoutMs: Math.max(
      500,
      Math.min(60_000, poolOverrides.connectionTimeoutMs ?? DEFAULT_PG_POOL_SETTINGS.connectionTimeoutMs)
    ),
    statementTimeoutMs: Math.max(
      500,
      Math.min(120_000, poolOverrides.statementTimeoutMs ?? DEFAULT_PG_POOL_SETTINGS.statementTimeoutMs)
    ),
    queryTimeoutMs: Math.max(
      500,
      Math.min(120_000, poolOverrides.queryTimeoutMs ?? DEFAULT_PG_POOL_SETTINGS.queryTimeoutMs)
    ),
    sslMode: poolOverrides.sslMode ?? DEFAULT_PG_POOL_SETTINGS.sslMode,
  };

  if (!trimmed) {
    return {
      configured: false,
      connectionString: '',
      host: '',
      port: 5432,
      database: '',
      user: '',
      sanitizedUrl: '',
      pool: basePool,
    };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new PostgresConfigurationError(
      'Invalid DATABASE_URL format. Expected postgresql://user:pass@host:port/database.'
    );
  }

  if (parsed.protocol !== 'postgresql:' && parsed.protocol !== 'postgres:') {
    throw new PostgresConfigurationError(
      `Unsupported DATABASE_URL protocol "${parsed.protocol}". Expected postgresql:// or postgres://.`
    );
  }

  if (!parsed.hostname) {
    throw new PostgresConfigurationError('Invalid DATABASE_URL: hostname is required.');
  }

  const port = parsed.port ? Number(parsed.port) : 5432;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new PostgresConfigurationError('Invalid DATABASE_URL: port must be between 1 and 65535.');
  }

  const database = parsed.pathname.replace(/^\/+/, '').trim();
  if (!database) {
    throw new PostgresConfigurationError('Invalid DATABASE_URL: database name is required.');
  }

  let user = '';
  try {
    user = parsed.username ? decodeURIComponent(parsed.username) : '';
  } catch {
    throw new PostgresConfigurationError('Invalid DATABASE_URL: malformed percent-encoded username.');
  }

  if (parsed.password) {
    try {
      decodeURIComponent(parsed.password);
    } catch {
      throw new PostgresConfigurationError(
        'Invalid DATABASE_URL: malformed percent-encoded password. URL-encode special characters like @ (%40), # (%23), : (%3A), / (%2F), % (%25).'
      );
    }
  }

  const sslMode = poolOverrides.sslMode ?? parseSslMode(envSslMode, parsed);

  return {
    configured: true,
    connectionString: trimmed,
    host: parsed.hostname,
    port,
    database,
    user,
    sanitizedUrl: redactPostgresUrl(trimmed),
    pool: {
      ...basePool,
      sslMode,
    },
  };
}

export function loadPostgresConfigFromEnv(
  env: Record<string, string | undefined> = process.env
): ParsedPostgresConfig {
  const minConnections = parseBoundedInt(env.PG_POOL_MIN, DEFAULT_PG_POOL_SETTINGS.minConnections, 0, 32);
  const maxConnections = parseBoundedInt(
    env.PG_POOL_MAX,
    DEFAULT_PG_POOL_SETTINGS.maxConnections,
    Math.max(1, minConnections),
    100
  );
  const idleTimeoutMs = parseBoundedInt(
    env.PG_IDLE_TIMEOUT_MS,
    DEFAULT_PG_POOL_SETTINGS.idleTimeoutMs,
    1_000,
    300_000
  );
  const connectionTimeoutMs = parseBoundedInt(
    env.PG_CONNECT_TIMEOUT_MS,
    DEFAULT_PG_POOL_SETTINGS.connectionTimeoutMs,
    500,
    60_000
  );
  const statementTimeoutMs = parseBoundedInt(
    env.PG_STATEMENT_TIMEOUT_MS,
    DEFAULT_PG_POOL_SETTINGS.statementTimeoutMs,
    500,
    120_000
  );
  const queryTimeoutMs = parseBoundedInt(
    env.PG_QUERY_TIMEOUT_MS,
    DEFAULT_PG_POOL_SETTINGS.queryTimeoutMs,
    500,
    120_000
  );

  return parseDatabaseUrl(
    env.DATABASE_URL,
    {
      minConnections,
      maxConnections,
      idleTimeoutMs,
      connectionTimeoutMs,
      statementTimeoutMs,
      queryTimeoutMs,
    },
    env.PG_SSL_MODE
  );
}

export function getSanitizedPostgresSummary(
  config: ParsedPostgresConfig
): SanitizedPostgresConfigSummary {
  return {
    configured: config.configured,
    host: config.configured ? config.host : null,
    port: config.configured ? config.port : null,
    database: config.configured ? config.database : null,
    sanitizedUrl: config.configured ? config.sanitizedUrl : null,
    pool: { ...config.pool },
  };
}
