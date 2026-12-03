import React, { useState } from 'react';
import { NavLink, useLocation, useNavigate } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import {
  BookOpenCheck,
  FileText,
  LayoutDashboard,
  Menu,
  MessageSquareText,
  Network,
  RefreshCw,
  Settings,
  Upload,
  X,
} from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import { apiFetch } from '../lib/api';

const NAV_ITEMS = [
  { to: '/dashboard', label: 'Dashboard', icon: LayoutDashboard },
  { to: '/documents', label: 'My Documents', icon: FileText },
  { to: '/chat', label: 'Chat AI', icon: MessageSquareText },
  { to: '/graph', label: 'Global Graph Mind', icon: Network },
  { to: '/settings', label: 'Settings', icon: Settings },
] as const;

export function AppShell({ children }: { children: React.ReactNode }) {
  const { user, settings } = useAuth();
  const location = useLocation();
  const navigate = useNavigate();
  const [mobileOpen, setMobileOpen] = useState(false);

  const ollamaHealth = useQuery({
    queryKey: [
      'ollama-health',
      settings?.ollama_base_url,
      settings?.primary_model,
      settings?.verification_model,
      settings?.fallback_model,
    ],
    queryFn: () =>
      apiFetch<{
        status: 'connected' | 'missing_models' | 'offline';
        reachable: boolean;
        installedModels: Array<{ name: string }>;
        missingRequiredModels?: string[];
        error?: string;
      }>('/api/settings/ollama-health'),
    refetchInterval: 30_000,
    retry: false,
  });

  const currentNav = NAV_ITEMS.find((item) => location.pathname.startsWith(item.to)) || NAV_ITEMS[0];

  return (
    <div className="min-h-screen flex bg-[#F8F7FC] dark:bg-slate-950 text-slate-900 dark:text-slate-100">
      {/* Mobile Overlay */}
      {mobileOpen && (
        <div
          className="fixed inset-0 z-40 bg-black/40 lg:hidden"
          onClick={() => setMobileOpen(false)}
        />
      )}

      {/* Dark Purple Sidebar */}
      <aside
        className={`fixed inset-y-0 left-0 z-50 w-64 bg-[#1E1338] text-white flex flex-col justify-between transition-transform duration-200 lg:static lg:translate-x-0 ${
          mobileOpen ? 'translate-x-0' : '-translate-x-full'
        }`}
      >
        <div>
          <div className="h-16 px-5 flex items-center justify-between border-b border-white/10">
            <div className="flex items-center gap-2.5 min-w-0">
              <div className="w-8 h-8 rounded-lg bg-violet-600 flex items-center justify-center shrink-0">
                <BookOpenCheck className="w-4 h-4 text-white" />
              </div>
              <span className="font-display font-bold text-base tracking-tight whitespace-nowrap truncate">
                DocuMind AI
              </span>
            </div>
            <button
              type="button"
              onClick={() => setMobileOpen(false)}
              className="lg:hidden p-1.5 rounded-lg text-violet-200 hover:bg-white/10"
              aria-label="Close navigation"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          <div className="px-4 pt-5 pb-2">
            <p className="px-2 text-[11px] font-medium text-violet-300/70 truncate">
              {settings?.workspace_name || 'DocuMind Workspace'}
            </p>
          </div>

          <nav className="px-3 space-y-1" aria-label="Main Navigation">
            {NAV_ITEMS.map((item) => {
              const Icon = item.icon;
              return (
                <NavLink
                  key={item.to}
                  to={item.to}
                  onClick={() => setMobileOpen(false)}
                  className={({ isActive }) =>
                    `flex items-center gap-3 px-3 py-2.5 rounded-lg text-sm font-medium transition-colors whitespace-nowrap ${
                      isActive
                        ? 'bg-violet-600 text-white shadow-sm'
                        : 'text-violet-100/80 hover:bg-white/10 hover:text-white'
                    }`
                  }
                >
                  <Icon className="w-4 h-4 shrink-0" />
                  <span className="truncate">{item.label}</span>
                </NavLink>
              );
            })}
          </nav>
        </div>

        <div className="p-4 border-t border-white/10">
          <button
            type="button"
            onClick={() => {
              setMobileOpen(false);
              navigate('/settings?tab=account');
            }}
            className="w-full flex items-center gap-3 p-2 rounded-lg hover:bg-white/10 transition-colors text-left"
          >
            {user?.avatar_url ? (
              <img
                src={user.avatar_url}
                alt={user.username}
                referrerPolicy="no-referrer"
                className="w-8 h-8 rounded-full object-cover shrink-0"
              />
            ) : (
              <div className="w-8 h-8 rounded-full bg-violet-500/30 border border-violet-400/40 flex items-center justify-center text-xs font-semibold text-white shrink-0">
                {(user?.username || 'U').slice(0, 2).toUpperCase()}
              </div>
            )}
            <div className="min-w-0 flex-1">
              <p className="text-xs font-medium text-white truncate">{user?.username}</p>
              <p className="text-[11px] text-violet-200/70 truncate">{user?.email}</p>
            </div>
          </button>
        </div>
      </aside>

      {/* Main Workspace */}
      <div className="flex-1 flex flex-col min-w-0">
        <header className="h-16 bg-white dark:bg-slate-900 border-b border-slate-200 dark:border-slate-800 px-4 sm:px-6 flex items-center justify-between gap-4 shrink-0">
          <div className="flex items-center gap-3 min-w-0">
            <button
              type="button"
              onClick={() => setMobileOpen(true)}
              className="lg:hidden p-2 rounded-lg text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800"
              aria-label="Open navigation"
            >
              <Menu className="w-5 h-5" />
            </button>
            <h1 className="text-base sm:text-lg font-semibold text-slate-900 dark:text-white truncate">
              {currentNav.label}
            </h1>
          </div>

          <div className="flex items-center gap-3 shrink-0">
            <div className="hidden sm:inline-flex items-center rounded-lg border overflow-hidden border-slate-200 dark:border-slate-700">
              <button
                type="button"
                onClick={() => navigate('/settings?tab=ai')}
                className={`inline-flex items-center gap-2 px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap ${
                  ollamaHealth.isLoading || ollamaHealth.isFetching
                    ? 'bg-slate-50 dark:bg-slate-800 text-slate-600 dark:text-slate-300'
                    : ollamaHealth.data?.status === 'connected'
                      ? 'bg-emerald-50 dark:bg-emerald-950/40 text-emerald-700 dark:text-emerald-300'
                      : ollamaHealth.data?.status === 'missing_models'
                        ? 'bg-amber-50 dark:bg-amber-950/40 text-amber-800 dark:text-amber-300'
                        : 'bg-red-50 dark:bg-red-950/40 text-red-700 dark:text-red-300'
                }`}
                title={ollamaHealth.data?.error || 'Configure Ollama Runtime'}
              >
                <span>
                  {ollamaHealth.isLoading || ollamaHealth.isFetching
                    ? 'Checking Connection...'
                    : ollamaHealth.data?.status === 'connected'
                      ? `Ollama Connected (${ollamaHealth.data.installedModels.length} models)`
                      : ollamaHealth.data?.status === 'missing_models'
                        ? `Missing Models (${ollamaHealth.data.missingRequiredModels?.length ?? 0}) · Configure`
                        : 'Ollama Offline · Configure'}
                </span>
              </button>
              <button
                type="button"
                onClick={() => void ollamaHealth.refetch()}
                disabled={ollamaHealth.isFetching}
                className="px-2 py-1.5 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-600 dark:text-slate-300 border-l border-slate-200 dark:border-slate-700 transition-colors"
                title="Retry Ollama connection check"
                aria-label="Retry Ollama connection check"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${ollamaHealth.isFetching ? 'animate-spin' : ''}`} />
              </button>
            </div>

            <button
              type="button"
              onClick={() => navigate('/documents')}
              className="inline-flex items-center gap-2 px-3.5 py-2 bg-violet-600 hover:bg-violet-700 text-white text-xs font-medium rounded-lg transition-colors whitespace-nowrap shrink-0"
            >
              <Upload className="w-3.5 h-3.5" />
              <span>Upload</span>
            </button>
          </div>
        </header>

        <main className="flex-1 p-4 sm:p-6 lg:p-8 overflow-y-auto">
          {children}
        </main>
      </div>
    </div>
  );
}
