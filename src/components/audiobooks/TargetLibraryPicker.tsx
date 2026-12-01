/**
 * Component: Target library picker (multi-library, fork)
 * Documentation: documentation/features/multi-library.md
 *
 * `useTargetLibraries` lists the libraries a request can go to (one shared SWR fetch);
 * `TargetLibraryPicker` renders nothing unless there is more than one.
 */

'use client';

import React from 'react';
import useSWR from 'swr';
import { fetchWithAuth } from '@/lib/utils/api';
/** Same SWR key as useExplicitMarkEnabled's (one shared request for the public providers response) */
const PROVIDERS_KEY = '/api/auth/providers';

export interface TargetLibraryOption {
  /** '' = the main library */
  id: string;
  name: string;
  primary: boolean;
}

const fetcher = async (url: string): Promise<TargetLibraryOption[]> => {
  const res = await fetchWithAuth(url);
  if (!res.ok) return [];
  return ((await res.json()).libraries ?? []) as TargetLibraryOption[];
};

const providersFetcher = async (url: string): Promise<{ hasExtraLibraries?: boolean }> => {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
};

/**
 * The libraries a request can go to. Reads the shared public providers response first (the same
 * SWR key the Explicit mark uses, so no extra request); /api/libraries is fetched only when extra
 * libraries exist. [] while loading and with a single library.
 */
export function useTargetLibraries(enabled = true): TargetLibraryOption[] {
  const { data: providers } = useSWR(enabled ? PROVIDERS_KEY : null, providersFetcher, { revalidateOnFocus: false });
  const { data } = useSWR(
    enabled && providers?.hasExtraLibraries ? '/api/libraries' : null,
    fetcher,
    { revalidateOnFocus: false, dedupingInterval: 60_000 }
  );
  return data ?? [];
}

interface PickerProps {
  libraries: TargetLibraryOption[];
  value: string;
  onChange: (id: string) => void;
  disabled?: boolean;
  className?: string;
}

export function TargetLibraryPicker({ libraries, value, onChange, disabled, className }: PickerProps) {
  if (libraries.length < 2) return null;
  return (
    <div className={`flex items-center gap-2 ${className ?? ''}`} data-testid="target-library-picker">
      <label htmlFor="target-library" className="text-sm text-gray-600 dark:text-gray-400 whitespace-nowrap">
        Add to
      </label>
      <select
        id="target-library"
        value={value}
        disabled={disabled}
        onChange={(e) => onChange(e.target.value)}
        className="flex-1 min-w-0 px-3 py-1.5 text-sm border border-gray-300 dark:border-gray-600 rounded-lg bg-white dark:bg-gray-800 text-gray-900 dark:text-gray-100"
      >
        {libraries.map((lib) => (
          <option key={lib.id || 'main'} value={lib.id}>{lib.name}</option>
        ))}
      </select>
    </div>
  );
}
