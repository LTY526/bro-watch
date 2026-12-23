import { HttpClient, HttpErrorResponse, HttpParams } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { firstValueFrom } from 'rxjs';

export class ApiError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly retryAfterSeconds?: number;

  constructor(
    message: string,
    status: number,
    options?: { code?: string; retryAfterSeconds?: number },
  ) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = options?.code;
    this.retryAfterSeconds = options?.retryAfterSeconds;
  }
}

export function extractApiError(err: unknown): ApiError {
  if (err instanceof ApiError) {
    return err;
  }

  if (err instanceof HttpErrorResponse) {
    const body = err.error;
    let message = 'Request failed';
    let code: string | undefined;

    if (body && typeof body === 'object') {
      const record = body as Record<string, unknown>;
      if (typeof record['error'] === 'string' && record['error'].trim().length > 0) {
        message = record['error'].trim();
      } else if (typeof record['message'] === 'string' && record['message'].trim().length > 0) {
        message = record['message'].trim();
      }
      if (typeof record['code'] === 'string' && record['code'].trim().length > 0) {
        code = record['code'].trim();
      }
    } else if (typeof body === 'string' && body.trim().length > 0) {
      message = body.trim();
    } else if (err.status === 0) {
      message = 'Unable to reach the server. Check your network connection.';
    } else if (err.statusText) {
      message = err.statusText;
    }

    let retryAfterSeconds: number | undefined;
    const retryAfterRaw = err.headers?.get('Retry-After');
    if (retryAfterRaw) {
      const parsed = Number.parseInt(retryAfterRaw, 10);
      if (Number.isFinite(parsed) && parsed > 0) {
        retryAfterSeconds = parsed;
      }
    }

    return new ApiError(message, err.status, { code, retryAfterSeconds });
  }

  if (err instanceof Error) {
    return new ApiError(err.message, 0);
  }

  return new ApiError('Unexpected error occurred', 0);
}

@Injectable({ providedIn: 'root' })
export class ApiService {
  private readonly http = inject(HttpClient);

  async get<T>(path: string, params?: Record<string, string | number | boolean>): Promise<T> {
    let httpParams = new HttpParams();
    if (params) {
      for (const [key, value] of Object.entries(params)) {
        httpParams = httpParams.set(key, String(value));
      }
    }
    try {
      return await firstValueFrom(
        this.http.get<T>(path, {
          withCredentials: true,
          params: httpParams,
        }),
      );
    } catch (err) {
      throw extractApiError(err);
    }
  }

  async post<T>(path: string, body?: unknown): Promise<T> {
    try {
      return await firstValueFrom(
        this.http.post<T>(path, body ?? {}, {
          withCredentials: true,
        }),
      );
    } catch (err) {
      throw extractApiError(err);
    }
  }

  async put<T>(path: string, body: unknown): Promise<T> {
    try {
      return await firstValueFrom(
        this.http.put<T>(path, body, {
          withCredentials: true,
        }),
      );
    } catch (err) {
      throw extractApiError(err);
    }
  }

  async patch<T>(path: string, body: unknown): Promise<T> {
    try {
      return await firstValueFrom(
        this.http.patch<T>(path, body, {
          withCredentials: true,
        }),
      );
    } catch (err) {
      throw extractApiError(err);
    }
  }

  async delete<T>(path: string): Promise<T> {
    try {
      return await firstValueFrom(
        this.http.delete<T>(path, {
          withCredentials: true,
        }),
      );
    } catch (err) {
      throw extractApiError(err);
    }
  }
}
