'use client';

import { createContext, useContext } from 'react';

export interface StaffMe {
  id: string;
  email: string;
  displayName: string;
  status: 'invited' | 'active' | 'disabled';
  roles: Array<{ id: string; name: string; templateKey: string | null }>;
  permissions: string[];
  mfa: {
    satisfiedThisSession: boolean;
    methods: string[];
    passkeys: Array<{ id: string; name: string; createdAt: string; lastUsedAt: string | null }>;
    recoveryCodesLeft: number;
  };
  environment: string;
}

export const StaffContext = createContext<{ me: StaffMe; reload: () => Promise<void> } | null>(
  null,
);

export function useStaff() {
  const v = useContext(StaffContext);
  if (!v) throw new Error('useStaff outside AdminShell');
  const can = (...keys: string[]) => keys.some((k) => v.me.permissions.includes(`platform.${k}`));
  return { ...v, can };
}

export const when = (v: string | null | undefined) => (v ? new Date(v).toLocaleString() : '—');
