import { EventEmitter } from 'node:events';
import net from 'node:net';
import tls from 'node:tls';
import {
  ParsedRedisConfig,
  SanitizedRedisConfigSummary,
  getSanitizedRedisSummary,
  loadRedisConfigFromEnv,
  parseRedisUrl,
  sanitizeRedisErrorMessage,
} from './redisConfig';
import { defaultRedisTelemetry, type RedisTelemetryComponent } from './redisTelemetry';

export interface RedisSocketLike extends EventEmitter {
  destroyed?: boolean;
  write(data: string | Uint8Array): boolean;
  destroy(error?: Error): void;
  setTimeout(timeout: number): void;
}

export type RedisSocketFactory = (config: ParsedRedisConfig) => RedisSocketLike;

export interface RedisPoolStats {
  configured: boolean;
  mode: 'pooled-redis' | 'memory-fallback';
  host: string | null;
  port: number | null;
  tls: boolean;
  totalConnections: number;
  activeConnections: number;
  idleConnections: number;
  waitingRequests: number;
  maxConnections: number;
  minConnections: number;
  circuitState: 'closed' | 'open';
  totalAcquired: number;
  totalTimeouts: number;
  totalErrors: number;
}

interface QueuedWaiter {
  resolve: (val: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface AcquireWaiter {
  resolve: (conn: PooledRedisConnection) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

function encodeRespCommand(args: string[]): string {
  let out = `*${args.length}\r\n`;
  for (const arg of args) {
    const safeArg = String(arg);
    const byteLen = Buffer.byteLength(safeArg, 'utf8');
    out += `$${byteLen}\r\n${safeArg}\r\n`;
  }
  return out;
}

function parseRespBuffer(buffer: Buffer): { value: unknown; bytesConsumed: number } | null {
  if (buffer.length === 0) return null;
  const crlfIndex = buffer.indexOf('\r\n');
  if (crlfIndex === -1) return null;

  const prefix = String.fromCharCode(buffer[0]);
  const line = buffer.subarray(1, crlfIndex).toString('utf8');
  const headerBytes = crlfIndex + 2;

  if (prefix === '+' || prefix === '-' || prefix === ':') {
    if (prefix === '-') {
      return { value: new Error(line), bytesConsumed: headerBytes };
    }
    if (prefix === ':') {
      return { value: Number(line), bytesConsumed: headerBytes };
    }
    return { value: line, bytesConsumed: headerBytes };
  }

  if (prefix === '$') {
    const len = Number(line);
    if (len === -1) {
      return { value: null, bytesConsumed: headerBytes };
    }
    if (!Number.isFinite(len) || len < 0) {
      return { value: new Error('Malformed RESP bulk length'), bytesConsumed: headerBytes };
    }
    if (buffer.length < headerBytes + len + 2) return null;
    const value = buffer.subarray(headerBytes, headerBytes + len).toString('utf8');
    return { value, bytesConsumed: headerBytes + len + 2 };
  }

  if (prefix === '*') {
    const count = Number(line);
    if (count === -1) return { value: null, bytesConsumed: headerBytes };
    if (!Number.isFinite(count) || count < 0) {
      return { value: new Error('Malformed RESP array count'), bytesConsumed: headerBytes };
    }
    let offset = headerBytes;
    const items: unknown[] = [];
    for (let i = 0; i < count; i++) {
      const parsed = parseRespBuffer(buffer.subarray(offset));
      if (!parsed) return null;
      items.push(parsed.value);
      offset += parsed.bytesConsumed;
    }
    return { value: items, bytesConsumed: offset };
  }

  return null;
}

function defaultSocketFactory(config: ParsedRedisConfig): RedisSocketLike {
  if (config.tls) {
    return tls.connect({
      host: config.host,
      port: config.port,
      servername: config.host,
      rejectUnauthorized: config.pool.tlsRejectUnauthorized,
    });
  }
  return net.createConnection({
    host: config.host,
    port: config.port,
  });
}

class PooledRedisConnection {
  readonly id: number;
  private socket: RedisSocketLike | null = null;
  private buffer = Buffer.alloc(0);
  private responseQueue: QueuedWaiter[] = [];
  private busy = false;
  private closed = false;
  private lastUsedAt = Date.now();

  constructor(
    id: number,
    private readonly config: ParsedRedisConfig,
    private readonly socketFactory: RedisSocketFactory,
    private readonly onDead: (conn: PooledRedisConnection) => void
  ) {
    this.id = id;
  }

  isBusy(): boolean {
    return this.busy;
  }

  isDead(): boolean {
    return this.closed || Boolean(this.socket?.destroyed);
  }

  getLastUsedAt(): number {
    return this.lastUsedAt;
  }

  markBusy(busy: boolean) {
    this.busy = busy;
    if (!busy) {
      this.lastUsedAt = Date.now();
    }
  }

  async connect(): Promise<void> {
    if (this.socket && !this.isDead()) return;
    const sock = this.socketFactory(this.config);
    this.socket = sock;

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        this.destroy(new Error(`Redis connect timeout after ${this.config.pool.connectTimeoutMs}ms`));
        reject(new Error(`Redis connect timeout after ${this.config.pool.connectTimeoutMs}ms`));
      }, this.config.pool.connectTimeoutMs);

      const fail = (err: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.destroy(err);
        reject(err);
      };

      sock.setTimeout(this.config.pool.connectTimeoutMs);
      sock.once('error', (err) => fail(err instanceof Error ? err : new Error(String(err))));
      sock.once('timeout', () => fail(new Error('Redis socket connect timeout')));

      const readyEvent = this.config.tls ? 'secureConnect' : 'connect';
      sock.once(readyEvent, async () => {
        if (settled) return;
        sock.setTimeout(0);
        sock.on('data', (chunk: Buffer | string) => {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          this.handleData(buf);
        });
        sock.on('error', (err) => {
          this.destroy(err instanceof Error ? err : new Error(String(err)));
        });
        sock.on('close', () => {
          this.destroy(new Error('Redis connection closed'));
        });

        try {
          if (this.config.password) {
            if (this.config.username) {
              await this.sendBatch([['AUTH', this.config.username, this.config.password]]);
            } else {
              await this.sendBatch([['AUTH', this.config.password]]);
            }
          }
          if (this.config.db > 0) {
            await this.sendBatch([['SELECT', String(this.config.db)]]);
          }
          settled = true;
          clearTimeout(timer);
          this.lastUsedAt = Date.now();
          resolve();
        } catch {
          clearTimeout(timer);
          // Scrub raw credentials from any auth handshake failure
          const safeErr = new Error('Redis authentication or database selection failed.');
          this.destroy(safeErr);
          settled = true;
          reject(safeErr);
        }
      });
    });
  }

  private handleData(chunk: Buffer) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    while (this.responseQueue.length > 0) {
      const parsed = parseRespBuffer(this.buffer);
      if (!parsed) break;
      this.buffer =
        parsed.bytesConsumed >= this.buffer.length
          ? Buffer.alloc(0)
          : this.buffer.subarray(parsed.bytesConsumed);
      const waiter = this.responseQueue.shift();
      if (!waiter) continue;
      clearTimeout(waiter.timer);
      if (parsed.value instanceof Error) {
        waiter.reject(parsed.value);
      } else {
        waiter.resolve(parsed.value);
      }
    }
  }

  async sendBatch(commands: string[][]): Promise<unknown[]> {
    if (commands.length === 0) return [];
    if (!this.socket || this.isDead()) {
      throw new Error('Redis pooled connection is not open');
    }
    const payload = commands.map((cmd) => encodeRespCommand(cmd)).join('');
    const promises = commands.map(
      () =>
        new Promise<unknown>((resolve, reject) => {
          const timer = setTimeout(() => {
            reject(
              new Error(`Redis command timed out after ${this.config.pool.commandTimeoutMs}ms`)
            );
          }, this.config.pool.commandTimeoutMs);
          this.responseQueue.push({ resolve, reject, timer });
        })
    );

    try {
      this.socket.write(payload);
    } catch (err) {
      const writeErr = err instanceof Error ? err : new Error(String(err));
      this.destroy(writeErr);
    }
    return Promise.all(promises);
  }

  destroy(err?: Error) {
    if (this.closed) return;
    this.closed = true;
    const failure = err || new Error('Redis connection closed');
    while (this.responseQueue.length > 0) {
      const waiter = this.responseQueue.shift();
      if (waiter) {
        clearTimeout(waiter.timer);
        waiter.reject(failure);
      }
    }
    if (this.socket && !this.socket.destroyed) {
      this.socket.destroy();
    }
    this.socket = null;
    this.onDead(this);
  }
}

export interface RedisPoolOptions {
  config?: ParsedRedisConfig;
  redisUrl?: string;
  socketFactory?: RedisSocketFactory;
}

/**
 * Bounded Redis connection pool with idle eviction, backpressure queue capping,
 * and circuit breaking designed for 100k concurrent user backends.
 */
export class RedisConnectionPool {
  readonly config: ParsedRedisConfig;
  private readonly socketFactory: RedisSocketFactory;
  private readonly connections = new Set<PooledRedisConnection>();
  private readonly waitQueue: AcquireWaiter[] = [];
  private nextConnectionId = 1;
  private pendingCreates = 0;
  private consecutiveFailures = 0;
  private circuitOpenUntil = 0;
  private totalAcquired = 0;
  private totalTimeouts = 0;
  private totalErrors = 0;
  private lastConnectionError: string | null = null;
  private idleTimer: ReturnType<typeof setInterval> | null = null;
  private drained = false;

  constructor(options: RedisPoolOptions = {}) {
    this.config = options.config
      ? options.config
      : options.redisUrl !== undefined
        ? parseRedisUrl(options.redisUrl)
        : loadRedisConfigFromEnv();
    this.socketFactory = options.socketFactory || defaultSocketFactory;

    if (this.config.configured) {
      const sweepIntervalMs = Math.max(5000, Math.min(30_000, this.config.pool.idleTimeoutMs / 2));
      this.idleTimer = setInterval(() => this.pruneIdleConnections(), sweepIntervalMs);
      this.idleTimer.unref?.();
    }
  }

  isConfigured(): boolean {
    return this.config.configured;
  }

  getLastError(): string | null {
    return this.lastConnectionError;
  }

  getSanitizedConfig(): SanitizedRedisConfigSummary {
    return getSanitizedRedisSummary(this.config);
  }

  getStats(): RedisPoolStats {
    let active = 0;
    let idle = 0;
    for (const conn of this.connections) {
      if (conn.isBusy()) active++;
      else idle++;
    }
    return {
      configured: this.config.configured,
      mode: this.config.configured ? 'pooled-redis' : 'memory-fallback',
      host: this.config.configured ? this.config.host : null,
      port: this.config.configured ? this.config.port : null,
      tls: this.config.tls,
      totalConnections: this.connections.size,
      activeConnections: active,
      idleConnections: idle,
      waitingRequests: this.waitQueue.length,
      maxConnections: this.config.pool.maxConnections,
      minConnections: this.config.pool.minConnections,
      circuitState: Date.now() < this.circuitOpenUntil ? 'open' : 'closed',
      totalAcquired: this.totalAcquired,
      totalTimeouts: this.totalTimeouts,
      totalErrors: this.totalErrors,
    };
  }

  async warmup(): Promise<void> {
    if (!this.config.configured || this.drained) return;
    const target = Math.min(this.config.pool.minConnections, this.config.pool.maxConnections);
    const needed = Math.max(0, target - (this.connections.size + this.pendingCreates));
    if (needed === 0) return;

    const results = await Promise.allSettled(
      Array.from({ length: needed }, async () => {
        const conn = await this.createConnection();
        conn.markBusy(false);
        this.dispatchWaiters();
      })
    );
    const firstFailure = results.find((r): r is PromiseRejectedResult => r.status === 'rejected');
    if (firstFailure && this.connections.size === 0) {
      const safeMsg = sanitizeRedisErrorMessage(firstFailure.reason, this.config);
      this.lastConnectionError = safeMsg;
      console.warn(
        `[redis] Initial warmup failed for ${this.config.sanitizedUrl}: ${safeMsg}`
      );
    }
  }

  private removeConnection(conn: PooledRedisConnection) {
    this.connections.delete(conn);
    this.dispatchWaiters();
  }

  private async createConnection(): Promise<PooledRedisConnection> {
    this.pendingCreates++;
    const conn = new PooledRedisConnection(
      this.nextConnectionId++,
      this.config,
      this.socketFactory,
      (dead) => this.removeConnection(dead)
    );
    try {
      await conn.connect();
      this.connections.add(conn);
      this.consecutiveFailures = 0;
      this.circuitOpenUntil = 0;
      this.lastConnectionError = null;
      return conn;
    } catch (err) {
      this.consecutiveFailures++;
      this.totalErrors++;
      this.lastConnectionError = sanitizeRedisErrorMessage(err, this.config);
      if (this.consecutiveFailures >= 5) {
        // 5s circuit breaker window prevents storming an unreachable Redis host
        this.circuitOpenUntil = Date.now() + 5000;
      }
      throw err;
    } finally {
      this.pendingCreates = Math.max(0, this.pendingCreates - 1);
    }
  }

  private dispatchWaiters() {
    while (this.waitQueue.length > 0) {
      const idleConn = this.findIdleConnection();
      if (!idleConn) break;
      const waiter = this.waitQueue.shift();
      if (!waiter) break;
      clearTimeout(waiter.timer);
      idleConn.markBusy(true);
      this.totalAcquired++;
      waiter.resolve(idleConn);
    }
  }

  private findIdleConnection(): PooledRedisConnection | null {
    for (const conn of this.connections) {
      if (!conn.isBusy() && !conn.isDead()) {
        return conn;
      }
    }
    return null;
  }

  private async acquire(): Promise<PooledRedisConnection> {
    if (!this.config.configured) {
      throw new Error('REDIS_URL is not configured.');
    }
    if (this.drained) {
      throw new Error('Redis connection pool is shutting down.');
    }
    if (Date.now() < this.circuitOpenUntil) {
      throw new Error('Redis circuit breaker is open.');
    }

    const idle = this.findIdleConnection();
    if (idle) {
      idle.markBusy(true);
      this.totalAcquired++;
      return idle;
    }

    if (this.connections.size + this.pendingCreates < this.config.pool.maxConnections) {
      const conn = await this.createConnection();
      conn.markBusy(true);
      this.totalAcquired++;
      return conn;
    }

    if (this.waitQueue.length >= this.config.pool.maxWaitQueue) {
      this.totalTimeouts++;
      throw new Error('Redis pool wait queue saturated (backpressure limit reached).');
    }

    return new Promise<PooledRedisConnection>((resolve, reject) => {
      const waiter: AcquireWaiter = {
        resolve,
        reject,
        timer: setTimeout(() => {
          const idx = this.waitQueue.indexOf(waiter);
          if (idx !== -1) this.waitQueue.splice(idx, 1);
          this.totalTimeouts++;
          reject(
            new Error(
              `Timed out waiting for pooled Redis connection after ${this.config.pool.acquireTimeoutMs}ms`
            )
          );
        }, this.config.pool.acquireTimeoutMs),
      };
      this.waitQueue.push(waiter);
    });
  }

  private release(conn: PooledRedisConnection) {
    if (conn.isDead() || this.drained) {
      this.connections.delete(conn);
      if (!this.drained && this.waitQueue.length > 0 && this.connections.size + this.pendingCreates < this.config.pool.maxConnections) {
        void this.createConnection()
          .then((fresh) => {
            fresh.markBusy(false);
            this.dispatchWaiters();
          })
          .catch(() => undefined);
      }
      return;
    }
    conn.markBusy(false);
    this.dispatchWaiters();
  }

  async executePipeline(
    commands: string[][],
    component: RedisTelemetryComponent = 'pool'
  ): Promise<unknown[]> {
    if (commands.length === 0) return [];
    defaultRedisTelemetry.recordPipeline(component, commands);
    const conn = await this.acquire();
    try {
      const result = await conn.sendBatch(commands);
      this.consecutiveFailures = 0;
      return result;
    } catch (err) {
      this.totalErrors++;
      this.consecutiveFailures++;
      const safeErr = sanitizeRedisErrorMessage(err, this.config);
      this.lastConnectionError = safeErr;
      defaultRedisTelemetry.recordError(component, safeErr, {
        logPrefix: `[redis:${component}]`,
      });
      if (this.consecutiveFailures >= 5) {
        this.circuitOpenUntil = Date.now() + 5000;
      }
      if (conn.isDead() || (err instanceof Error && err.message.includes('timed out'))) {
        conn.destroy(err instanceof Error ? err : new Error(String(err)));
      }
      throw err;
    } finally {
      this.release(conn);
    }
  }

  async executeCommand(
    args: string[],
    component: RedisTelemetryComponent = 'pool'
  ): Promise<unknown> {
    const [result] = await this.executePipeline([args], component);
    return result;
  }

  async ping(component: RedisTelemetryComponent = 'healthCheck'): Promise<boolean> {
    if (!this.config.configured) return false;
    try {
      const resp = await this.executeCommand(['PING'], component);
      const ok = resp === 'PONG';
      if (ok) {
        this.lastConnectionError = null;
      } else {
        this.lastConnectionError = 'Unexpected PING response from Redis server.';
      }
      return ok;
    } catch (err) {
      this.lastConnectionError = sanitizeRedisErrorMessage(err, this.config);
      return false;
    }
  }

  pruneIdleConnections(now = Date.now()): number {
    if (!this.config.configured) return 0;
    let evicted = 0;
    for (const conn of Array.from(this.connections)) {
      if (this.connections.size <= this.config.pool.minConnections) break;
      if (
        !conn.isBusy() &&
        now - conn.getLastUsedAt() >= this.config.pool.idleTimeoutMs
      ) {
        conn.destroy(new Error('Evicted idle Redis connection'));
        evicted++;
      }
    }
    return evicted;
  }

  async drain(): Promise<void> {
    this.drained = true;
    if (this.idleTimer) {
      clearInterval(this.idleTimer);
      this.idleTimer = null;
    }
    while (this.waitQueue.length > 0) {
      const waiter = this.waitQueue.shift();
      if (waiter) {
        clearTimeout(waiter.timer);
        waiter.reject(new Error('Redis connection pool drained.'));
      }
    }
    for (const conn of Array.from(this.connections)) {
      conn.destroy(new Error('Redis connection pool drained.'));
    }
    this.connections.clear();
  }
}

export function createRedisPool(options: RedisPoolOptions = {}): RedisConnectionPool {
  return new RedisConnectionPool(options);
}
