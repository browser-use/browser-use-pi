import type { CDP } from './cdp.js';

interface Solve {
  vendor?: string;
  url?: string;
  startedAt: number;
}
interface Finish {
  success: boolean;
  /** No finished event came within lostAfterMs, e.g. the connection dropped mid-solve. */
  lost?: boolean;
  vendor?: string;
  url?: string;
}
/** The solver gives up after at most 120 s; a solve still open well past that has no finish coming. */
const lostAfterMs = 150_000;

const where = ({ vendor, url }: { vendor?: string; url?: string }) =>
  `${vendor ? ` (${vendor})` : ''}${url ? ` on ${url.slice(0, 200)}` : ''}`;

/** Browser.cloud({captchaSolver: false}): switch the cloud solver off when the connection opens. */
export const disableCaptchaSolver = (connection: CDP) =>
  (connection.send as (method: string, params: object) => Promise<unknown>)(
    'BrowserUse.setCaptchaSolverEnabled',
    { enabled: false },
  );

/**
 * Browser Use Cloud's captcha solver, through the BrowserUse CDP domain the cloud browser adds.
 * Its events are not replayed, so one watch follows them for the whole connection.
 */
export class CaptchaWatch {
  /** Solves started without a finished event, by target. */
  private active = new Map<string, Solve>();
  private unreported: string[] = [];
  constructor(cdp: CDP) {
    const previous = cdp.observeEvent;
    cdp.observeEvent = (method, raw, session) => {
      previous?.(method, raw, session);
      if (method.startsWith('BrowserUse.captchaSolver')) this.event(method, raw);
    };
  }

  private event(method: string, raw: unknown) {
    const event = (raw ?? {}) as Partial<Solve & Finish & { targetId: string; enabled: boolean }>;
    const solve = {
      ...(typeof event.vendor === 'string' && event.vendor ? { vendor: event.vendor } : {}),
      ...(typeof event.url === 'string' && event.url ? { url: event.url } : {}),
    };
    const key = String(event.targetId ?? '');
    if (method === 'BrowserUse.captchaSolverStarted') {
      this.active.set(key, { ...solve, startedAt: Date.now() });
    } else if (method === 'BrowserUse.captchaSolverFinished') {
      this.active.delete(key);
      this.finish({ success: event.success === true, ...solve });
    }
  }

  private finish(finish: Finish) {
    const outcome = finish.lost
      ? `no result after ${lostAfterMs / 1000} s`
      : finish.success
        ? 'solved'
        : 'not solved';
    this.unreported.push(`[Captcha solver finished: ${outcome}${where(finish)}.]`);
  }

  /** Close solves whose finished event will not come. */
  private prune() {
    for (const [key, solve] of this.active)
      if (Date.now() - solve.startedAt > lostAfterMs) {
        this.active.delete(key);
        const { startedAt: _, ...rest } = solve;
        this.finish({ success: false, lost: true, ...rest });
      }
  }

  /** Lines for the cell output: every cell while a solve runs, a finished solve once. */
  note() {
    this.prune();
    const lines = this.unreported.splice(0);
    for (const solve of this.active.values())
      lines.push(
        `[Captcha solver running${where(solve)} for ${Math.round((Date.now() - solve.startedAt) / 1000)} s.]`,
      );
    return lines.join('\n');
  }
}
