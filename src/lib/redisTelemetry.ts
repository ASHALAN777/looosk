export type RedisTelemetryComponent =
  | 'rateLimiter'
  | 'aiQueue'
  | 'aiLock'
  | 'driveLock'
  | 'archiveLock'
  | 'jobQueue'
  | 'totp'
  | 'healthCheck'
  | 'pool';

export type RedisCommandKind = 'read' | 'write';

export interface RedisComponentCounts {
  commands: number;
  reads: number;
  writes: number;
  lastCommandAtMs: number | null;
}

export interface RedisErrorEntry {
  component: RedisTelemetryComponent;
  message: string;
  atIso: string;
  count: number;
}

export interface RedisTelemetrySnapshot {
  startedAtIso: string;
  uptimeSeconds: number;
  totalCommands: number;
  totalReads: number;
  totalWrites: number;
  estimatedRatePerMinute: number;
  byComponent: Record<RedisTelemetryComponent, RedisComponentCounts>;
  byCommand: Record<string, number>;
  recentErrors: RedisErrorEntry[];
}

const COMPONENTS: RedisTelemetryComponent[] = [
  'rateLimiter',
  'aiQueue',
  'aiLock',
  'driveLock',
  'archiveLock',
  'jobQueue',
  'totp',
  'healthCheck',
  'pool',
];

const READ_COMMANDS = new Set([
  'GET',
  'MGET',
  'HGET',
  'HMGET',
  'HGETALL',
  'LRANGE',
  'LLEN',
  'SCARD',
  'SMEMBERS',
  'SISMEMBER',
  'ZCARD',
  'ZRANGE',
  'ZRANGEBYSCORE',
  'EXISTS',
  'TTL',
  'PTTL',
  'PING',
  'INFO',
  'XREAD',
  'XRANGE',
  'XLEN',
]);

function makeEmptyByComponent(): Record<RedisTelemetryComponent, RedisComponentCounts> {
  const map = {} as Record<RedisTelemetryComponent, RedisComponentCounts>;
  for (const c of COMPONENTS) {
    map[c] = { commands: 0, reads: 0, writes: 0, lastCommandAtMs: null };
  }
  return map;
}

export function classifyRedisCommandKind(command: string): RedisCommandKind {
  const upper = String(command || '').trim().toUpperCase();
  if (READ_COMMANDS.has(upper)) return 'read';
  return 'write';
}

export class RedisTelemetryTracker {
  private startedAtMs = Date.now();
  private totalCommands = 0;
  private totalReads = 0;
  private totalWrites = 0;
  private byComponent = makeEmptyByComponent();
  private byCommand = new Map<string, number>();
  private recentErrors: RedisErrorEntry[] = [];
  private lastErrorLogAtMs = new Map<string, number>();

  record(
    component: RedisTelemetryComponent,
    command: string,
    options?: { kind?: RedisCommandKind; opCount?: number }
  ): void {
    const cleanCmd = String(command || 'UNKNOWN')
      .trim()
      .toUpperCase()
      .replace(/[^A-Z0-9:._-]/g, '_')
      .slice(0, 40) || 'UNKNOWN';
    const opCount = Math.max(1, Math.floor(options?.opCount ?? 1));
    const kind = options?.kind ?? classifyRedisCommandKind(cleanCmd);
    const now = Date.now();

    this.totalCommands += opCount;
    if (kind === 'read') this.totalReads += opCount;
    else this.totalWrites += opCount;

    const bucket = this.byComponent[component] ?? this.byComponent.pool;
    bucket.commands += opCount;
    if (kind === 'read') bucket.reads += opCount;
    else bucket.writes += opCount;
    bucket.lastCommandAtMs = now;

    if (!this.byCommand.has(cleanCmd) && this.byCommand.size >= 128) {
      return;
    }
    this.byCommand.set(cleanCmd, (this.byCommand.get(cleanCmd) ?? 0) + opCount);
  }

  recordPipeline(component: RedisTelemetryComponent, commands: string[][]): void {
    for (const args of commands) {
      if (!Array.isArray(args) || args.length === 0) continue;
      const op = String(args[0] || '').trim().toUpperCase();
      if (!op || op === 'MULTI' || op === 'EXEC') continue;
      this.record(component, op);
    }
  }

  recordError(
    component: RedisTelemetryComponent,
    sanitizedMessage: string,
    options?: { logPrefix?: string; throttleMs?: number }
  ): boolean {
    const cleanMsg = String(sanitizedMessage || 'Unknown Redis error').trim().slice(0, 200);
    const now = Date.now();
    const existing = this.recentErrors.find(
      (e) => e.component === component && e.message === cleanMsg
    );
    if (existing) {
      existing.count += 1;
      existing.atIso = new Date(now).toISOString();
    } else {
      this.recentErrors.unshift({
        component,
        message: cleanMsg,
        atIso: new Date(now).toISOString(),
        count: 1,
      });
      if (this.recentErrors.length > 10) {
        this.recentErrors.length = 10;
      }
    }
    const throttleMs = options?.throttleMs ?? 60_000;
    const logKey = `${component}:${cleanMsg}`;
    const lastLogged = this.lastErrorLogAtMs.get(logKey) ?? 0;
    if (now - lastLogged >= throttleMs) {
      this.lastErrorLogAtMs.set(logKey, now);
      if (options?.logPrefix && process.env.NODE_ENV !== 'test') {
        console.error(`${options.logPrefix}: ${cleanMsg}`);
      }
      return true;
    }
    return false;
  }

  getSnapshot(): RedisTelemetrySnapshot {
    const elapsedMs = Math.max(1000, Date.now() - this.startedAtMs);
    const byComponentCopy = {} as Record<RedisTelemetryComponent, RedisComponentCounts>;
    for (const c of COMPONENTS) {
      byComponentCopy[c] = { ...this.byComponent[c] };
    }
    const byCommandObj: Record<string, number> = {};
    for (const [k, v] of this.byCommand.entries()) {
      byCommandObj[k] = v;
    }
    return {
      startedAtIso: new Date(this.startedAtMs).toISOString(),
      uptimeSeconds: Math.floor(elapsedMs / 1000),
      totalCommands: this.totalCommands,
      totalReads: this.totalReads,
      totalWrites: this.totalWrites,
      estimatedRatePerMinute:
        Math.round((this.totalCommands / (elapsedMs / 60_000)) * 100) / 100,
      byComponent: byComponentCopy,
      byCommand: byCommandObj,
      recentErrors: this.recentErrors.map((e) => ({ ...e })),
    };
  }

  reset(): void {
    this.startedAtMs = Date.now();
    this.totalCommands = 0;
    this.totalReads = 0;
    this.totalWrites = 0;
    this.byComponent = makeEmptyByComponent();
    this.byCommand.clear();
    this.recentErrors = [];
    this.lastErrorLogAtMs.clear();
  }
}

export const defaultRedisTelemetry = new RedisTelemetryTracker();

export function getRedisTelemetrySnapshot(): RedisTelemetrySnapshot {
  return defaultRedisTelemetry.getSnapshot();
}

export function resetRedisTelemetry(): void {
  defaultRedisTelemetry.reset();
}
