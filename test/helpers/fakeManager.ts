import { EventEmitter } from 'events';
import http from 'http';
import { vi } from 'vitest';

// The manager's HTTP answers, played in place of http.request: one answer per request, chosen by the path's last part.

export type Answer = { status: number; body?: unknown } | 'silent' | 'down';

export interface FakeManager {
  requests: string[];
  answers: Record<string, Answer | (() => Answer)>;
}

export function fakeManager(answers: FakeManager['answers'] = {}): FakeManager {
  const manager: FakeManager = { requests: [], answers };
  vi.spyOn(http, 'request').mockImplementation(((options: any, onResponse: (res: any) => void) => {
    const req: any = new EventEmitter();
    req.destroy = () => undefined;
    req.end = () => {
      const name = String(options.path).split('/').pop()!;
      manager.requests.push(`${options.method} ${name}`);
      const given = manager.answers[name];
      const answer = typeof given === 'function' ? given() : given;
      if (answer === undefined) throw new Error(`no answer for ${name}`);
      if (answer === 'silent') return;
      if (answer === 'down') {
        queueMicrotask(() => req.emit('error', new Error('connect ECONNREFUSED')));
        return;
      }
      const res: any = new EventEmitter();
      res.statusCode = answer.status;
      onResponse(res);
      res.emit('data', JSON.stringify(answer.body ?? {}));
      res.emit('end');
    };
    return req;
  }) as any);
  return manager;
}

export const updateStatus = (running: unknown, last: unknown = null): Answer => ({ status: 200, body: { success: true, running, last } });
export const NOT_FOUND: Answer = { status: 404, body: { success: false, error: 'Not found' } };
