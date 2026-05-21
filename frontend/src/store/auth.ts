import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import type { KycStatus, Role } from '@/lib/types';

// Data-only slice of AuthState — prevents setAuth from overwriting function keys
type AuthData = {
  address?: string | null;
  isAuthenticated?: boolean;
  isAdmin?: boolean;
  kycStatus?: KycStatus;
  role?: Role | null;
};

interface AuthState {
  address: string | null;
  isAuthenticated: boolean;
  isAdmin: boolean;
  kycStatus: KycStatus;
  role: Role | null;
  setAuth: (p: AuthData) => void;
  signIn: (address: string) => void;
  signOut: () => void;
}

// Resolve the API base URL — falls back to localhost:3001 for dev
const API_BASE = import.meta.env.VITE_API_URL ?? 'http://localhost:3001';

export const useAuth = create<AuthState>()(
  persist(
    (set) => ({
      address: null,
      isAuthenticated: false,
      isAdmin: false,
      kycStatus: 'not_found',
      role: null,
      setAuth: (p) => set(p),
      // isAdmin starts false — AppLayout hydrates it from GET /api/auth/me
      signIn: (address) => set({
        address,
        isAuthenticated: true,
        isAdmin: false,
      }),
      // Calls backend logout to destroy server session before clearing local state.
      // Uses the env-driven API base URL so the request reaches the Express server
      // even in local dev where Vite runs on a different port than the backend.
      signOut: () => {
        fetch(`${API_BASE}/api/auth/logout`, { method: 'POST', credentials: 'include' }).catch(() => {});
        set({ address: null, isAuthenticated: false, isAdmin: false, kycStatus: 'not_found', role: null });
      },
    }),
    { name: 'Credencia.auth.v1' }
  )
);
