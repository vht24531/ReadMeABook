/**
 * Component: Premiumize Copy Jobs
 * Documentation: documentation/integrations/premiumize.md
 *
 * In-process registry of running cloud-to-local copies, keyed by transfer id. Module level
 * so it outlives a service instance the manager re-creates after a settings change. Speed is
 * a moving figure over the last progress samples.
 */

import type { CopyProgress } from './local-copy';

/** A copy that failed this many times in a row reports the download as failed */
export const MAX_COPY_FAILURES = 5;

export interface CopyJobStatus {
  running: boolean;
  done: boolean;
  totalBytes: number;
  doneBytes: number;
  /** Bytes per second over the recent samples */
  speed: number;
  failures: number;
  lastError?: string;
}

interface CopyJob extends CopyJobStatus {
  abort: AbortController;
  /** Resolves once the copy stopped (finished, failed or aborted) */
  settled: Promise<void>;
  sampleAt: number;
  sampleBytes: number;
}

const jobs = new Map<string, CopyJob>();

export function copyStatus(transferId: string): CopyJobStatus | null {
  const job = jobs.get(transferId);
  if (!job) return null;
  const { running, done, totalBytes, doneBytes, speed, failures, lastError } = job;
  return { running, done, totalBytes, doneBytes, speed, failures, lastError };
}

/**
 * Start (or restart after a failure) the copy for a transfer; a running or finished copy is
 * left alone. `run` streams the files and resolves with the total bytes.
 */
export function startCopy(
  transferId: string,
  run: (signal: AbortSignal, onProgress: (p: CopyProgress) => void) => Promise<number>,
  onDone: (bytes: number) => Promise<void>,
  onError: (message: string, failures: number) => void
): void {
  const previous = jobs.get(transferId);
  if (previous?.running || previous?.done) return;

  const now = Date.now();
  const job: CopyJob = {
    running: true,
    done: false,
    totalBytes: previous?.totalBytes ?? 0,
    doneBytes: previous?.doneBytes ?? 0,
    speed: 0,
    failures: previous?.failures ?? 0,
    abort: new AbortController(),
    settled: Promise.resolve(),
    sampleAt: now,
    sampleBytes: previous?.doneBytes ?? 0,
  };
  jobs.set(transferId, job);

  const onProgress = (p: CopyProgress) => {
    job.totalBytes = p.totalBytes;
    job.doneBytes = p.doneBytes;
    const t = Date.now();
    if (t - job.sampleAt >= 1000) {
      job.speed = Math.max(0, Math.round(((p.doneBytes - job.sampleBytes) * 1000) / (t - job.sampleAt)));
      job.sampleAt = t;
      job.sampleBytes = p.doneBytes;
    }
  };

  job.settled = run(job.abort.signal, onProgress)
    .then(async (bytes) => {
      if (job.abort.signal.aborted) return;
      await onDone(bytes);
      job.running = false;
      job.done = true;
      job.speed = 0;
      job.lastError = undefined;
    })
    .catch((error: unknown) => {
      job.running = false;
      job.speed = 0;
      if (job.abort.signal.aborted) return;
      job.failures += 1;
      job.lastError = error instanceof Error ? error.message : String(error);
      onError(job.lastError, job.failures);
    });
}

/** Longest wait for an aborted copy to stop before its files are removed */
const CANCEL_WAIT_MS = 10_000;

/**
 * Stop a running copy and forget it (cancel / delete). Resolves once the copy stopped
 * writing (or after 10 s), so removing its folder next can't race the last writes.
 */
export async function cancelCopy(transferId: string): Promise<void> {
  const job = jobs.get(transferId);
  jobs.delete(transferId);
  if (!job?.running) return;
  job.abort.abort();
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([
    job.settled,
    new Promise<void>((resolve) => { timer = setTimeout(resolve, CANCEL_WAIT_MS); }),
  ]);
  if (timer) clearTimeout(timer);
}

/** Tests only */
export async function resetCopyJobs(): Promise<void> {
  await Promise.all([...jobs.keys()].map((id) => cancelCopy(id)));
}
