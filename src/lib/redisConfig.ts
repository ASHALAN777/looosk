export interface RedisPoolSettings {
  minConnections: number;
  maxConnections: number;
  connectTimeoutMs: number;
  commandTimeoutMs: number;
  acquireTimeoutMs: number;
  idleTimeoutMs: number;
  maxWaitQueue: number;
  tlsRejectUnauthorized: boolean;
}

export interface ParsedRedisConfig {
  configured: boolean;
  host: string;
  port: number;
  tls: boolean;
  db: number;
  username: string;
  password: string;
  pool: RedisPoolSettings;
  sanitizedUrl: string;
}

export interface SanitizedRedisConfigSummary {
  configured: boolean;
  host: string | null;
  port: number | null;
  tls: boolean;
  db: number | null;
  sanitizedUrl: string | null;
  pool: RedisPoolSettings;
}

const DEFAULT_POOL_SETTINGS: RedisPoolSettings = {
  minConnections: 2,
  maxConnections: 24,
  connectTimeoutMs: 3000,
  commandTimeoutMs: 1500,
  acquireTimeoutMs: 1000,
  idleTimeoutMs: 45_000,
  maxWaitQueue: 2500,
  tlsRejectUnauthorized: true,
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

export function redactRedisUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl.trim());
    const protocol = parsed.protocol;
    const host = parsed.hostname || 'unknown';
    const port = parsed.port ? `:${parsed.port}` : '';
    const dbPath = parsed.pathname && parsed.pathname !== '/' ? parsed.pathname : '';
    const authMarker = parsed.password || parsed.username ? '***@' : '';
    return `${protocol}//${authMarker}${host}${port}${dbPath}`;
  } catch {
    return '[REDACTED_INVALID_REDIS_URL]';
  }
}

export function parseRedisUrl(
  rawUrl: string | undefined,
  poolOverrides: Partial<RedisPoolSettings> = {}
): ParsedRedisConfig {
  const minConnections = Math.max(
    0,
    Math.min(32, poolOverrides.minConnections ?? DEFAULT_POOL_SETTINGS.minConnections)
  );
  const maxConnections = Math.max(
    Math.max(1, minConnections),
    Math.min(128, poolOverrides.maxConnections ?? DEFAULT_POOL_SETTINGS.maxConnections)
  );

  const pool: RedisPoolSettings = {
    minConnections,
    maxConnections,
    connectTimeoutMs: Math.max(
      250,
      Math.min(30_000, poolOverrides.connectTimeoutMs ?? DEFAULT_POOL_SETTINGS.connectTimeoutMs)
    ),
    commandTimeoutMs: Math.max(
      100,
      Math.min(30_000, poolOverrides.commandTimeoutMs ?? DEFAULT_POOL_SETTINGS.commandTimeoutMs)
    ),
    acquireTimeoutMs: Math.max(
      50,
      Math.min(15_000, poolOverrides.acquireTimeoutMs ?? DEFAULT_POOL_SETTINGS.acquireTimeoutMs)
    ),
    idleTimeoutMs: Math.max(
      1000,
      Math.min(600_000, poolOverrides.idleTimeoutMs ?? DEFAULT_POOL_SETTINGS.idleTimeoutMs)
    ),
    maxWaitQueue: Math.max(
      10,
      Math.min(20_000, poolOverrides.maxWaitQueue ?? DEFAULT_POOL_SETTINGS.maxWaitQueue)
    ),
    tlsRejectUnauthorized:
      poolOverrides.tlsRejectUnauthorized ?? DEFAULT_POOL_SETTINGS.tlsRejectUnauthorized,
  };

  let trimmed = rawUrl?.trim() || '';
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    trimmed = trimmed.slice(1, -1).trim();
  }
  if (/^REDIS_URL\s*=/i.test(trimmed)) {
    trimmed = trimmed.replace(/^REDIS_URL\s*=\s*/i, '').trim();
    if (
      (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'"))
    ) {
      trimmed = trimmed.slice(1, -1).trim();
    }
  }
  if (/^redis-cli\b/i.test(trimmed)) {
    const hasTlsFlag = /(?:^|\s)--tls(?:\s|$)/i.test(trimmed);
    const uriMatch = trimmed.match(/rediss?:\/\/[^\s'"]+/i);
    if (uriMatch) {
      trimmed = uriMatch[0];
      if (hasTlsFlag && trimmed.toLowerCase().startsWith('redis://')) {
        trimmed = `rediss://${trimmed.slice('redis://'.length)}`;
      }
    }
  }

  if (!trimmed) {
    return {
      configured: false,
      host: '',
      port: 6379,
      tls: false,
      db: 0,
      username: '',
      password: '',
      pool,
      sanitizedUrl: '',
    };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('Invalid REDIS_URL format. Expected redis:// or rediss:// URI.');
  }

  if (parsed.protocol !== 'redis:' && parsed.protocol !== 'rediss:') {
    throw new Error(
      `Unsupported REDIS_URL scheme "${parsed.protocol}". Only redis: and rediss: are allowed.`
    );
  }

  if (!parsed.hostname) {
    throw new Error('Invalid REDIS_URL: hostname is required.');
  }

  const tls = parsed.protocol === 'rediss:';
  const defaultPort = tls ? 6380 : 6379;
  const port = parsed.port ? Number(parsed.port) : defaultPort;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('Invalid REDIS_URL: port must be between 1 and 65535.');
  }

  const rawDb = parsed.pathname.replace(/^\/+/, '');
  let db = 0;
  if (rawDb) {
    if (!/^\d+$/.test(rawDb)) {
      throw new Error('Invalid REDIS_URL: database index must be numeric.');
    }
    db = Number(rawDb);
    if (db < 0 || db > 15) {
      throw new Error('Invalid REDIS_URL: database index must be between 0 and 15.');
    }
  }

  let username = '';
  let password = '';
  try {
    username = parsed.username ? decodeURIComponent(parsed.username) : '';
    password = parsed.password ? decodeURIComponent(parsed.password) : '';
  } catch {
    throw new Error('Invalid REDIS_URL: malformed percent-encoded credentials.');
  }

  return {
    configured: true,
    host: parsed.hostname,
    port,
    tls,
    db,
    username,
    password,
    pool,
    sanitizedUrl: redactRedisUrl(trimmed),
  };
}

export function loadRedisConfigFromEnv(
  env: Record<string, string | undefined> = process.env
): ParsedRedisConfig {
  const minConnections = parseBoundedInt(env.REDIS_POOL_MIN, DEFAULT_POOL_SETTINGS.minConnections, 0, 32);
  const maxConnections = parseBoundedInt(
    env.REDIS_POOL_MAX,
    DEFAULT_POOL_SETTINGS.maxConnections,
    Math.max(1, minConnections),
    128
  );
  const connectTimeoutMs = parseBoundedInt(
    env.REDIS_CONNECT_TIMEOUT_MS,
    DEFAULT_POOL_SETTINGS.connectTimeoutMs,
    250,
    30_000
  );
  const commandTimeoutMs = parseBoundedInt(
    env.REDIS_COMMAND_TIMEOUT_MS,
    DEFAULT_POOL_SETTINGS.commandTimeoutMs,
    100,
    30_000
  );
  const acquireTimeoutMs = parseBoundedInt(
    env.REDIS_ACQUIRE_TIMEOUT_MS,
    DEFAULT_POOL_SETTINGS.acquireTimeoutMs,
    50,
    15_000
  );
  const idleTimeoutMs = parseBoundedInt(
    env.REDIS_IDLE_TIMEOUT_MS,
    DEFAULT_POOL_SETTINGS.idleTimeoutMs,
    1000,
    600_000
  );
  const maxWaitQueue = parseBoundedInt(
    env.REDIS_MAX_WAIT_QUEUE,
    DEFAULT_POOL_SETTINGS.maxWaitQueue,
    10,
    20_000
  );
  const tlsRejectUnauthorized = env.REDIS_TLS_REJECT_UNAUTHORIZED !== 'false';

  return parseRedisUrl(env.REDIS_URL, {
    minConnections,
    maxConnections,
    connectTimeoutMs,
    commandTimeoutMs,
    acquireTimeoutMs,
    idleTimeoutMs,
    maxWaitQueue,
    tlsRejectUnauthorized,
  });
}

export function getSanitizedRedisSummary(
  config: ParsedRedisConfig
): SanitizedRedisConfigSummary {
  return {
    configured: config.configured,
    host: config.configured ? config.host : null,
    port: config.configured ? config.port : null,
    tls: config.tls,
    db: config.configured ? config.db : null,
    sanitizedUrl: config.configured ? config.sanitizedUrl : null,
    pool: { ...config.pool },
  };
}

export type RedisEnvConfigStatus = 'missing' | 'empty' | 'configured' | 'invalid';

export interface RedisEnvDiagnostics {
  envVarName: 'REDIS_URL';
  present: boolean;
  nonEmpty: boolean;
  status: RedisEnvConfigStatus;
  config: ParsedRedisConfig;
  error: string | null;
  /**
   * Names only (never values) of Upstash/Railway/Redis-like environment keys present in env.
   * Helps diagnose misnamed env vars without exposing any URL, token, or password.
   */
  detectedAlternateKeys: string[];
}

const KNOWN_ALTERNATE_REDIS_KEYS = [
  'UPSTASH_REDIS_URL',
  'UPSTASH_REDIS_REST_URL',
  'UPSTASH_REDIS_REST_TOKEN',
  'REDIS_PRIVATE_URL',
  'REDIS_PUBLIC_URL',
  'REDIS_TLS_URL',
  'REDIS_CONNECTION_STRING',
  'REDIS_URI',
  'REDIS_HOST',
  'KV_URL',
];

export function sanitizeRedisErrorMessage(
  err: unknown,
  config?: Pick<ParsedRedisConfig, 'password' | 'username'>
): string {
  let msg = err instanceof Error ? err.message : String(err ?? 'Unknown Redis error');
  if (config?.password && config.password.length > 0) {
    msg = msg.split(config.password).join('[REDACTED]');
  }
  if (config?.username && config.username.length > 0 && config.username !== 'default') {
    msg = msg.split(config.username).join('[REDACTED]');
  }
  msg = msg
    .replace(/rediss?:\/\/[^\s'"]+/gi, '[REDACTED_REDIS_URL]')
    .replace(/https?:\/\/[^\s'"]*upstash[^\s'"]*/gi, '[REDACTED_UPSTASH_URL]')
    .replace(/\bAUTH\s+\S+(?:\s+\S+)?/gi, 'AUTH [REDACTED]')
    .slice(0, 240);
  return msg;
}

export function detectAlternateRedisEnvKeys(
  env: Record<string, string | undefined> = process.env
): string[] {
  const found = new Set<string>();
  const knownSet = new Set(KNOWN_ALTERNATE_REDIS_KEYS);
  for (const key of Object.keys(env)) {
    const val = env[key];
    if (val === undefined || val === null || String(val).trim() === '') continue;
    if (key === 'REDIS_URL') continue;
    if (
      knownSet.has(key) ||
      (key.trim() === 'REDIS_URL' && key !== 'REDIS_URL') ||
      key.toUpperCase() === 'REDIS_URL'
    ) {
      found.add(key);
    }
  }
  return Array.from(found).sort();
}

export function inspectRedisEnvDiagnostics(
  env: Record<string, string | undefined> = process.env
): RedisEnvDiagnostics {
  const raw = env.REDIS_URL;
  const present = Object.prototype.hasOwnProperty.call(env, 'REDIS_URL') && raw !== undefined;
  const nonEmpty = Boolean(raw && raw.trim().length > 0);
  const detectedAlternateKeys = detectAlternateRedisEnvKeys(env);

  if (!present) {
    return {
      envVarName: 'REDIS_URL',
      present: false,
      nonEmpty: false,
      status: 'missing',
      config: loadRedisConfigFromEnv({ ...env, REDIS_URL: undefined }),
      error: null,
      detectedAlternateKeys,
    };
  }

  if (!nonEmpty) {
    return {
      envVarName: 'REDIS_URL',
      present: true,
      nonEmpty: false,
      status: 'empty',
      config: loadRedisConfigFromEnv({ ...env, REDIS_URL: undefined }),
      error: 'REDIS_URL is present in environment but empty or whitespace.',
      detectedAlternateKeys,
    };
  }

  try {
    const config = loadRedisConfigFromEnv(env);
    return {
      envVarName: 'REDIS_URL',
      present: true,
      nonEmpty: true,
      status: config.configured ? 'configured' : 'empty',
      config,
      error: config.configured ? null : 'REDIS_URL resolved to an empty value after trimming.',
      detectedAlternateKeys,
    };
  } catch (err) {
    return {
      envVarName: 'REDIS_URL',
      present: true,
      nonEmpty: true,
      status: 'invalid',
      config: loadRedisConfigFromEnv({ ...env, REDIS_URL: undefined }),
      error: sanitizeRedisErrorMessage(err),
      detectedAlternateKeys,
    };
  }
}

