import { sanitizeErrorMessage } from '../security/redact';

export type Aria2TaskState = 'active' | 'waiting' | 'paused' | 'error' | 'complete' | 'removed';

export interface AddDownloadTaskInput {
  url: string;
  dir: string;
  out?: string;
  headers?: Record<string, string>;
  split?: number;
  maxConnectionPerServer?: number;
  maxDownloadLimit?: string;
  continue?: boolean;
}

export interface DownloadTaskFile {
  path: string;
  length: number;
  completedLength: number;
  selected: boolean;
}

export interface DownloadTaskStatus {
  gid: string;
  status: Aria2TaskState;
  totalLength: number;
  completedLength: number;
  downloadSpeed: number;
  errorCode?: string;
  errorMessage?: string;
  files: DownloadTaskFile[];
}

export interface GlobalDownloaderOptions {
  maxConcurrentDownloads?: number;
  maxOverallDownloadLimit?: string;
  maxDownloadLimit?: string;
}

export interface DownloadTaskOptionUpdate {
  maxDownloadLimit?: string;
}

export function normalizeAria2SpeedLimit(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === '0') {
    return '0';
  }
  const match = /^([1-9]\d*)([KMG])?$/i.exec(trimmed);
  if (!match) {
    return trimmed;
  }
  const amount = Number(match[1]);
  const unit = (match[2] ?? '').toUpperCase();
  if (unit === 'G') {
    // aria2c only accepts plain bytes, K, or M for speed limits
    return `${amount * 1024}M`;
  }
  return `${amount}${unit}`;
}

export interface DownloaderAdapter {
  addUri(input: AddDownloadTaskInput): Promise<string>;
  tellStatus(gid: string): Promise<DownloadTaskStatus | null>;
  pause(gid: string): Promise<void>;
  unpause(gid: string): Promise<void>;
  forceRemove(gid: string): Promise<void>;
  ping(): Promise<{ ok: boolean; version?: string; detail?: string }>;
  changeGlobalOption(options: GlobalDownloaderOptions): Promise<void>;
  changeOption?(gid: string, options: DownloadTaskOptionUpdate): Promise<void>;
}

export interface Aria2AdapterOptions {
  rpcUrl: string;
  rpcSecret?: string;
  fetchFn?: typeof fetch;
  timeoutMs?: number;
  getSecrets?: () => Iterable<string | null | undefined>;
}

const HOP_BY_HOP_HEADERS = new Set([
  'host',
  'content-length',
  'transfer-encoding',
  'connection',
  'keep-alive',
  'proxy-connection',
  'te',
  'trailer',
  'upgrade',
]);

const HEADER_NAME_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

export function validateProxyHeaders(
  headers?: Record<string, string> | null,
): Record<string, string> {
  if (!headers) return {};

  const validated: Record<string, string> = {};
  for (const [rawKey, rawValue] of Object.entries(headers)) {
    const key = rawKey.trim();
    if (!key) continue;
    if (!HEADER_NAME_PATTERN.test(key)) {
      throw new Error(`Invalid HTTP header name: "${key}"`);
    }
    if (HOP_BY_HOP_HEADERS.has(key.toLowerCase())) {
      throw new Error(`Forbidden hop-by-hop HTTP header: "${key}"`);
    }
    if (typeof rawValue !== 'string') {
      throw new Error(`HTTP header "${key}" value must be a string`);
    }
    if (/[\r\n\0]/.test(rawValue)) {
      throw new Error(`HTTP header "${key}" contains forbidden control characters`);
    }
    validated[key] = rawValue;
  }

  return validated;
}

interface JsonRpcResponse<T> {
  id: string;
  jsonrpc: string;
  result?: T;
  error?: {
    code: number;
    message: string;
  };
}

interface RawAria2Status {
  gid?: string;
  status?: Aria2TaskState;
  totalLength?: string;
  completedLength?: string;
  downloadSpeed?: string;
  errorCode?: string;
  errorMessage?: string;
  files?: Array<{
    path?: string;
    length?: string;
    completedLength?: string;
    selected?: string | boolean;
  }>;
}

export class Aria2Adapter implements DownloaderAdapter {
  private readonly rpcUrl: string;
  private readonly rpcSecret?: string;
  private readonly fetchFn: typeof fetch;
  private readonly timeoutMs: number;
  private readonly getSecrets?: () => Iterable<string | null | undefined>;
  private requestCounter = 0;

  constructor(options: Aria2AdapterOptions) {
    this.rpcUrl = options.rpcUrl;
    this.rpcSecret = options.rpcSecret;
    this.fetchFn = options.fetchFn ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 10_000;
    this.getSecrets = options.getSecrets;
  }

  private collectSecrets(extra?: string[]): string[] {
    const list: string[] = [];
    if (this.rpcSecret) list.push(this.rpcSecret);
    if (this.getSecrets) {
      for (const s of this.getSecrets()) {
        if (s) list.push(s);
      }
    }
    if (extra) list.push(...extra);
    return list;
  }

  private async rpcCall<T>(
    method: string,
    params: unknown[] = [],
    options?: { timeoutMs?: number; extraSecrets?: string[] },
  ): Promise<T> {
    const fullParams = this.rpcSecret ? [`token:${this.rpcSecret}`, ...params] : params;
    const id = `bw-${++this.requestCounter}`;
    const timeoutMs = options?.timeoutMs ?? this.timeoutMs;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const response = await this.fetchFn(this.rpcUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id,
          method,
          params: fullParams,
        }),
        signal: controller.signal,
      });

      const payload = (await response.json()) as JsonRpcResponse<T>;
      if (payload.error) {
        const safeMsg = sanitizeErrorMessage(
          payload.error.message,
          this.collectSecrets(options?.extraSecrets),
        );
        const err = new Error(`aria2 RPC error (${payload.error.code}): ${safeMsg}`);
        (err as { rpcCode?: number }).rpcCode = payload.error.code;
        throw err;
      }

      if (!response.ok) {
        throw new Error(`aria2 RPC HTTP ${response.status}`);
      }

      return payload.result as T;
    } catch (err) {
      if (err instanceof Error && 'rpcCode' in err) {
        throw err;
      }
      const safe = sanitizeErrorMessage(err, this.collectSecrets(options?.extraSecrets));
      throw new Error(`aria2 RPC call failed: ${safe}`);
    } finally {
      clearTimeout(timer);
    }
  }

  async addUri(input: AddDownloadTaskInput): Promise<string> {
    const parsedUrl = new URL(input.url);
    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
      throw new Error('Only http:// and https:// URLs are supported');
    }

    const headers = validateProxyHeaders(input.headers);
    const shouldContinue = input.continue === true;
    const aria2Options: Record<string, string | string[]> = {
      dir: input.dir,
      'allow-overwrite': shouldContinue ? 'false' : 'true',
      'auto-file-renaming': 'false',
      continue: shouldContinue ? 'true' : 'false',
      'file-allocation': 'none',
      'max-tries': '10',
      'retry-wait': '3',
      'connect-timeout': '20',
      timeout: '30',
    };

    if (input.out) {
      aria2Options.out = input.out;
    }

    const split = Math.max(1, Math.min(16, Math.floor(input.split ?? 16)));
    aria2Options.split = String(split);
    aria2Options['max-connection-per-server'] = String(
      Math.max(1, Math.min(16, Math.floor(input.maxConnectionPerServer ?? split))),
    );

    if (input.maxDownloadLimit !== undefined && input.maxDownloadLimit.trim().length > 0) {
      aria2Options['max-download-limit'] = normalizeAria2SpeedLimit(input.maxDownloadLimit);
    }

    const headerLines = Object.entries(headers).map(([k, v]) => `${k}: ${v}`);
    if (headerLines.length > 0) {
      aria2Options.header = headerLines;
    }

    const extraSecrets = [input.url, ...Object.values(headers)];
    return this.rpcCall<string>('aria2.addUri', [[input.url], aria2Options], { extraSecrets });
  }

  async tellStatus(gid: string): Promise<DownloadTaskStatus | null> {
    try {
      const raw = await this.rpcCall<RawAria2Status>('aria2.tellStatus', [
        gid,
        [
          'gid',
          'status',
          'totalLength',
          'completedLength',
          'downloadSpeed',
          'errorCode',
          'errorMessage',
          'files',
        ],
      ]);

      return {
        gid: raw.gid ?? gid,
        status: raw.status ?? 'waiting',
        totalLength: Number(raw.totalLength ?? 0) || 0,
        completedLength: Number(raw.completedLength ?? 0) || 0,
        downloadSpeed: Number(raw.downloadSpeed ?? 0) || 0,
        errorCode: raw.errorCode,
        errorMessage: raw.errorMessage
          ? sanitizeErrorMessage(raw.errorMessage, this.collectSecrets())
          : undefined,
        files: (raw.files ?? []).map((f) => ({
          path: f.path ?? '',
          length: Number(f.length ?? 0) || 0,
          completedLength: Number(f.completedLength ?? 0) || 0,
          selected: f.selected === true || f.selected === 'true',
        })),
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message.toLowerCase() : '';
      if (msg.includes('is not found')) {
        return null;
      }
      throw err;
    }
  }

  async pause(gid: string): Promise<void> {
    await this.rpcCall<string>('aria2.pause', [gid]);
  }

  async unpause(gid: string): Promise<void> {
    await this.rpcCall<string>('aria2.unpause', [gid]);
  }

  async forceRemove(gid: string): Promise<void> {
    try {
      await this.rpcCall<string>('aria2.forceRemove', [gid]);
    } catch (err) {
      const msg = err instanceof Error ? err.message.toLowerCase() : '';
      if (!msg.includes('is not found') && !msg.includes('cannot be removed')) {
        throw err;
      }
    }
    try {
      await this.rpcCall<string>('aria2.removeDownloadResult', [gid]);
    } catch {
      // Best-effort cleanup of completed/stopped result entry
    }
  }

  async ping(): Promise<{ ok: boolean; version?: string; detail?: string }> {
    try {
      const result = await this.rpcCall<{ version?: string }>('aria2.getVersion', [], {
        timeoutMs: 3000,
      });
      return { ok: true, version: result?.version };
    } catch {
      return { ok: false, detail: 'aria2 RPC unavailable' };
    }
  }

  async changeGlobalOption(options: GlobalDownloaderOptions): Promise<void> {
    const payload: Record<string, string> = {};
    if (options.maxConcurrentDownloads !== undefined) {
      payload['max-concurrent-downloads'] = String(
        Math.max(1, Math.min(16, Math.floor(options.maxConcurrentDownloads))),
      );
    }
    if (options.maxOverallDownloadLimit !== undefined) {
      payload['max-overall-download-limit'] = normalizeAria2SpeedLimit(
        options.maxOverallDownloadLimit,
      );
    }
    if (options.maxDownloadLimit !== undefined) {
      payload['max-download-limit'] = normalizeAria2SpeedLimit(options.maxDownloadLimit);
    }
    if (Object.keys(payload).length === 0) return;
    await this.rpcCall<string>('aria2.changeGlobalOption', [payload]);
  }

  async changeOption(gid: string, options: DownloadTaskOptionUpdate): Promise<void> {
    const payload: Record<string, string> = {};
    if (options.maxDownloadLimit !== undefined) {
      payload['max-download-limit'] = normalizeAria2SpeedLimit(options.maxDownloadLimit);
    }
    if (Object.keys(payload).length === 0) return;
    try {
      await this.rpcCall<string>('aria2.changeOption', [gid, payload]);
    } catch (err) {
      const msg = err instanceof Error ? err.message.toLowerCase() : '';
      if (msg.includes('is not found') || msg.includes('cannot be changed')) {
        return;
      }
      throw err;
    }
  }
}

export class UnconfiguredDownloaderAdapter implements DownloaderAdapter {
  async addUri(): Promise<string> {
    throw new Error('Download engine is not configured (ARIA2_RPC_URL is unset)');
  }

  async tellStatus(): Promise<DownloadTaskStatus | null> {
    return null;
  }

  async pause(): Promise<void> {
    throw new Error('Download engine is not configured (ARIA2_RPC_URL is unset)');
  }

  async unpause(): Promise<void> {
    throw new Error('Download engine is not configured (ARIA2_RPC_URL is unset)');
  }

  async forceRemove(): Promise<void> {
    // No-op when unconfigured
  }

  async ping(): Promise<{ ok: boolean; version?: string; detail?: string }> {
    return { ok: false, detail: 'aria2 RPC not configured' };
  }

  async changeGlobalOption(): Promise<void> {
    // No-op
  }

  async changeOption(): Promise<void> {
    // No-op
  }
}
