/**
 * Component: Ebooks settings, Z-Library account box (fork)
 * Documentation: documentation/features/ebook-downloads.md
 */

'use client';

import React, { useState } from 'react';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';
import type { SourceTest } from './useEbooksSettings';

interface Props {
  configured: boolean;
  email: string;
  busy: string | null;
  test?: SourceTest;
  onSignIn: (b: { action: 'login'; email: string; password: string } | { action: 'session'; userId: string; userKey: string }) => Promise<boolean>;
  onSignOut: () => void;
}

export function ZlibAccountBox({ configured, email, busy, test, onSignIn, onSignOut }: Props) {
  const [mode, setMode] = useState<'login' | 'session'>('login');
  const [form, setForm] = useState({ email: '', password: '', userId: '', userKey: '' });
  const [editing, setEditing] = useState(false);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    const ok =
      mode === 'login'
        ? await onSignIn({ action: 'login', email: form.email, password: form.password })
        : await onSignIn({ action: 'session', userId: form.userId, userKey: form.userKey });
    if (ok) {
      setForm({ email: '', password: '', userId: '', userKey: '' });
      setEditing(false);
    }
  };

  if (configured && !editing) {
    return (
      <div className="flex flex-wrap items-center justify-between gap-3" data-testid="zlib-account">
        <div className="min-w-0">
          <p className="text-sm font-medium text-gray-900 dark:text-gray-100">
            <span className="inline-block w-2 h-2 rounded-full bg-emerald-500 mr-2 align-middle" />
            Signed in{email ? ` as ${email}` : ''}
          </p>
          {test?.downloadsLimit ? (
            <p className="text-xs text-gray-500 dark:text-gray-400 mt-1" data-testid="zlib-quota">
              Downloads today: {test.downloadsToday ?? 0} of {test.downloadsLimit}
            </p>
          ) : null}
        </div>
        <div className="flex gap-2">
          <Button variant="secondary" size="sm" onClick={() => setEditing(true)}>
            Change account
          </Button>
          <Button variant="secondary" size="sm" onClick={onSignOut} disabled={busy === 'logout'}>
            Sign out
          </Button>
        </div>
      </div>
    );
  }

  return (
    <form onSubmit={submit} className="space-y-3" data-testid="zlib-signin">
      <div className="flex gap-1 text-xs" role="tablist">
        {(['login', 'session'] as const).map((m) => (
          <button
            key={m}
            type="button"
            role="tab"
            aria-selected={mode === m}
            onClick={() => setMode(m)}
            className={`px-3 py-1.5 rounded-lg font-medium ${mode === m ? 'bg-blue-50 text-blue-700 dark:bg-blue-500/15 dark:text-blue-300' : 'text-gray-500 hover:text-gray-700 dark:text-gray-400'}`}
          >
            {m === 'login' ? 'E-mail and password' : 'Account id and key'}
          </button>
        ))}
      </div>
      {mode === 'login' ? (
        <div className="grid gap-3 sm:grid-cols-2">
          <Input type="email" autoComplete="username" placeholder="E-mail" aria-label="Z-Library e-mail" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} required />
          <Input type="password" autoComplete="current-password" placeholder="Password" aria-label="Z-Library password" value={form.password} onChange={(e) => setForm({ ...form, password: e.target.value })} required />
        </div>
      ) : (
        <div className="grid gap-3 sm:grid-cols-2">
          <Input placeholder="remix_userid" aria-label="Z-Library account id" inputMode="numeric" value={form.userId} onChange={(e) => setForm({ ...form, userId: e.target.value })} required className="font-mono" />
          <Input type="password" placeholder="remix_userkey" aria-label="Z-Library account key" value={form.userKey} onChange={(e) => setForm({ ...form, userKey: e.target.value })} required className="font-mono" />
        </div>
      )}
      <p className="text-xs text-gray-500 dark:text-gray-400">
        {mode === 'login'
          ? 'The password is used once to sign in and is not stored. A free account is enough.'
          : 'From a browser signed in to Z-Library: the cookies remix_userid and remix_userkey. Use this if signing in with the password is refused.'}
      </p>
      <div className="flex gap-2">
        <Button type="submit" variant="primary" size="sm" disabled={busy === 'login'}>
          {busy === 'login' ? 'Signing in…' : 'Sign in'}
        </Button>
        {configured && (
          <Button type="button" variant="secondary" size="sm" onClick={() => setEditing(false)}>
            Cancel
          </Button>
        )}
      </div>
    </form>
  );
}
