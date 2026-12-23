import '@angular/compiler';
import { HttpErrorResponse, HttpHeaders } from '@angular/common/http';
import { describe, expect, it } from 'bun:test';
import { ApiError, extractApiError } from './api.service';

describe('extractApiError', () => {
  it('extracts structured backend error message, status, code, and Retry-After on 429', () => {
    const httpErr = new HttpErrorResponse({
      status: 429,
      statusText: 'Too Many Requests',
      headers: new HttpHeaders({ 'Retry-After': '45' }),
      error: { error: 'Too many requests. Please try again later.', code: 'RATE_LIMITED' },
    });

    const extracted = extractApiError(httpErr);
    expect(extracted).toBeInstanceOf(ApiError);
    expect(extracted.status).toBe(429);
    expect(extracted.message).toBe('Too many requests. Please try again later.');
    expect(extracted.code).toBe('RATE_LIMITED');
    expect(extracted.retryAfterSeconds).toBe(45);
  });

  it('handles network error (status 0) cleanly', () => {
    const httpErr = new HttpErrorResponse({ status: 0, statusText: 'Unknown Error' });
    const extracted = extractApiError(httpErr);
    expect(extracted.status).toBe(0);
    expect(extracted.message).toContain('Unable to reach the server');
  });
});
