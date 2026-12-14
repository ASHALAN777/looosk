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
