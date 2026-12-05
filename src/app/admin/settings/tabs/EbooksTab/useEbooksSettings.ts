/**
 * Component: Ebooks settings tab, state + API calls (fork)
 * Documentation: documentation/features/ebook-downloads.md
 */

'use client';

import { useCallback, useEffect, useState } from 'react';
import { fetchWithAuth } from '@/lib/utils/api';

export interface EbooksSettingsView {
  enabled: boolean;
  zlib: { configured: boolean; email: string; domains: string; defaultDomains: string };
  libgen: { enabled: boolean; domains: string; defaultDomains: string };
  retentionDays: number;
  format: string;
  language: string;
}

export interface SourceTest {
  ok: boolean;
  message: string;
  downloadsToday?: number;
  downloadsLimit?: number;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- loosely typed JSON from our own route
type Json = Record<string, any>;

async function call(method: string, body?: unknown): Promise<{ ok: boolean; data: Json }> {
  const res = await fetchWithAuth('/api/admin/settings/ebooks', {
    method,
    ...(body !== undefined ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}),
  });
  let data: Json = {};
  try {
    data = await res.json();
  } catch {
    data = {};
  }
  return { ok: res.ok, data };
}

export function useEbooksSettings(onSuccess: (m: string) => void, onError: (m: string) => void) {
  const [settings, setSettings] = useState<EbooksSettingsView | null>(null);
  const [draft, setDraft] = useState<EbooksSettingsView | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [tests, setTests] = useState<Record<string, SourceTest> | null>(null);

  const apply = (v: EbooksSettingsView) => {
    setSettings(v);
    setDraft(v);
  };

  useEffect(() => {
    let alive = true;
    call('GET').then(({ ok, data }) => {
      if (!alive) return;
      if (ok) apply(data as EbooksSettingsView);
      else onError(data.error || 'Could not load the ebook settings');
    });
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const signIn = useCallback(
    async (body: { action: 'login'; email: string; password: string } | { action: 'session'; userId: string; userKey: string }) => {
      setBusy('login');
      try {
        const { ok, data } = await call('POST', body);
        if (!ok) {
          onError(data.error || 'Z-Library sign-in failed');
          return false;
        }
        apply(data as EbooksSettingsView);
        setTests(data.account ? { zlibrary: { ok: true, message: `Signed in as ${data.account.name || data.account.email}`, downloadsToday: data.account.downloadsToday, downloadsLimit: data.account.downloadsLimit } } : null);
        onSuccess('Z-Library account connected');
        return true;
      } finally {
        setBusy(null);
      }
    },
    [onError, onSuccess]
  );

  const signOut = useCallback(async () => {
    setBusy('logout');
    try {
      const { ok, data } = await call('POST', { action: 'logout' });
      if (!ok) return onError(data.error || 'Could not remove the account');
      apply(data as EbooksSettingsView);
      setTests(null);
      onSuccess('Z-Library account removed; ebook downloads are off');
    } finally {
      setBusy(null);
    }
  }, [onError, onSuccess]);

  const test = useCallback(async () => {
    setBusy('test');
    try {
      const { ok, data } = await call('POST', { action: 'test' });
      if (!ok) return onError(data.error || 'Test failed');
      setTests(data.results);
    } finally {
      setBusy(null);
    }
  }, [onError]);

  const save = useCallback(async () => {
    if (!draft) return;
    setBusy('save');
    try {
      const { ok, data } = await call('PUT', {
        enabled: draft.enabled,
        libgenEnabled: draft.libgen.enabled,
        zlibDomains: draft.zlib.domains,
        libgenDomains: draft.libgen.domains,
        retentionDays: draft.retentionDays,
        format: draft.format,
        language: draft.language,
      });
      if (!ok) return onError(data.error || 'Could not save');
      apply(data as EbooksSettingsView);
      onSuccess('Ebook settings saved');
    } finally {
      setBusy(null);
    }
  }, [draft, onError, onSuccess]);

  const dirty = !!settings && !!draft && JSON.stringify(settings) !== JSON.stringify(draft);
  return { settings, draft, setDraft, busy, tests, signIn, signOut, test, save, dirty };
}
