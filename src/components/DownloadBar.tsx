import React from 'react';
import type { QueueJob } from '../types';

export const isActiveJob = (job: QueueJob) => /^(queued|downloading|processing)$/.test(job.status);

// The server gives a download this stretch of a job's progress (server/acquire.mjs).
const STARTS = 15;
const ENDS = 75;

/** How much of the file has arrived, in percent; 0 while that is not known. */
export const downloadShare = (job: QueueJob) =>
  job.status === 'downloading'
    ? Math.max(0, Math.min(100, Math.round(((job.progress - STARTS) / (ENDS - STARTS)) * 100)))
    : 0;

/** How far a running download is. A source that does not say how large the file is gets a bar without a number. */
export const DownloadBar: React.FC<{ job: QueueJob; className?: string }> = ({ job, className = '' }) => {
  const share = downloadShare(job);
  const known = share > 0;
  const label =
    job.status === 'queued'
      ? 'Waiting its turn…'
      : job.status === 'processing'
        ? 'Shelving it…'
        : known
          ? `Downloading ${share}%`
          : 'Downloading…';
  return (
    <div
      role="progressbar"
      aria-label={`${job.title}: ${label}`}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={known ? share : undefined}
      className={`w-full max-w-[150px] ${className}`}
    >
      <div className="h-[3px] rounded-full bg-[#f4f1ea]/12 overflow-hidden">
        <div
          className={`h-full rounded-full bg-[#e2729b] transition-[width] duration-500 ${known ? '' : 'motion-safe:animate-pulse'}`}
          style={{ width: known ? `${share}%` : job.status === 'queued' ? '8%' : '100%' }}
        />
      </div>
      <div className="mt-1 font-mono-editorial tabular-nums text-[11px] text-[#e2729b] whitespace-nowrap">{label}</div>
    </div>
  );
};
