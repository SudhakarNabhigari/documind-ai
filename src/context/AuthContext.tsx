import React, { createContext, useCallback, useContext, useEffect, useState } from 'react';
import { apiFetch, setAuthToken } from '../lib/api';

export interface UserProfile {
  id: string;
  username: string;
  email: string;
  role: string;
  avatar_url: string | null;
}

export interface UserSettings {
  workspace_name: string;
  language: string;
  default_page: string;
  ollama_base_url: string;
  primary_model: string;
  verification_model: string;
  fallback_model: string;
  embedding_model: string;
  temperature: number;
  max_tokens: number;
  context_window: number;
  max_upload_mb: number;
  ocr_enabled: boolean;
  chunk_size: number;
  chunk_overlap: number;
  retrieval_top_k: number;
  token_budget_daily: number;
  graph_layout: 'force' | 'hierarchical' | 'radial';
  graph_show_concepts: boolean;
  graph_show_entities: boolean;
  graph_show_topics: boolean;
  graph_animate: boolean;
  notify_upload: boolean;
  notify_processing: boolean;
  notify_errors: boolean;
  theme: 'light' | 'dark' | 'system';
  show_verification_panel: boolean;
  strict_grounding: boolean;
}

interface AuthContextValue {
  user: UserProfile | null;
  settings: UserSettings | null;
  loading: boolean;
  login: (identifier: string, password: string) => Promise<void>;
  register: (username: string, email: string, password: string) => Promise<void>;
  logout: () => Promise<void>;
  refreshUser: () => Promise<void>;
  refreshSettings: () => Promise<void>;
  applyTheme: (theme: 'light' | 'dark' | 'system') => void;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [user, setUser] = useState<UserProfile | null>(null);
  const [settings, setSettings] = useState<UserSettings | null>(null);
  const [loading, setLoading] = useState(true);

  const applyTheme = useCallback((theme: 'light' | 'dark' | 'system') => {
    const root = document.documentElement;
    if (theme === 'dark') {
      root.classList.add('dark');
    } else if (theme === 'light') {
      root.classList.remove('dark');
    } else {
      const prefersDark = window.matchMedia?.('(prefers-color-scheme: dark)').matches;
      root.classList.toggle('dark', Boolean(prefersDark));
    }
  }, []);

  const refreshSettings = useCallback(async () => {
    try {
      const res = await apiFetch<{ settings: UserSettings }>('/api/settings');
      setSettings(res.settings);
      applyTheme(res.settings.theme);
    } catch {
      // ignore if unauthenticated
    }
  }, [applyTheme]);

  const refreshUser = useCallback(async () => {
    try {
      const res = await apiFetch<{ user: UserProfile }>('/api/auth/me');
      setUser(res.user);
      await refreshSettings();
    } catch {
      setUser(null);
      setSettings(null);
      setAuthToken(null);
    } finally {
      setLoading(false);
    }
  }, [refreshSettings]);

  useEffect(() => {
    void refreshUser();
  }, [refreshUser]);

  const login = async (identifier: string, password: string) => {
    const res = await apiFetch<{ token: string; user: UserProfile }>('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ identifier, password }),
    });
    setAuthToken(res.token);
    setUser(res.user);
    await refreshSettings();
  };

  const register = async (username: string, email: string, password: string) => {
    const res = await apiFetch<{ token: string; user: UserProfile }>('/api/auth/register', {
      method: 'POST',
      body: JSON.stringify({ username, email, password }),
    });
    setAuthToken(res.token);
    setUser(res.user);
    await refreshSettings();
  };

  const logout = async () => {
    try {
      await apiFetch('/api/auth/logout', { method: 'POST' });
    } catch {
      // clear local state even if session already expired
    }
    setAuthToken(null);
    setUser(null);
    setSettings(null);
    applyTheme('light');
  };

  return (
    <AuthContext.Provider
      value={{
        user,
        settings,
        loading,
        login,
        register,
        logout,
        refreshUser,
        refreshSettings,
        applyTheme,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used inside AuthProvider');
  return ctx;
}
