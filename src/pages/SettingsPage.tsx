import React, { useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AlertCircle,
  CheckCircle2,
  Cpu,
  Download,
  HelpCircle,
  KeyRound,
  LogOut,
  Play,
  RefreshCw,
  RotateCcw,
  Save,
  Shield,
  User,
} from 'lucide-react';
import { useAuth, type UserSettings } from '../context/AuthContext';
import { apiFetch, formatDateTime } from '../lib/api';

type SettingsTab =
  | 'general'
  | 'ai'
  | 'processing'
  | 'graph'
  | 'notifications'
  | 'appearance'
  | 'security'
  | 'account'
  | 'support';

interface SettingsPayload {
  settings: UserSettings;
  todayTokenUsage: number;
  promptVersions: Array<{ id: string; name: string; version: string; stage: string; schema_name: string }>;
  recentExecutions: Array<{
    id: string;
    stage: string;
    model_name: string;
    duration_ms: number;
    prompt_tokens: number;
    completion_tokens: number;
    token_source: string;
    validation_outcome: string;
    error_message: string | null;
    created_at: string;
  }>;
  recentAuditLogs: Array<{
    id: string;
    action: string;
    entity_type: string;
    status: string;
    created_at: string;
  }>;
  evaluationRuns: Array<{
    task_number: number;
    task_name: string;
    test_input: string;
    expected_behavior: string;
    actual_behavior: string;
    status: string;
    explanation: string;
    executed_at: string;
  }>;
}

interface OllamaHealth {
  status: 'connected' | 'missing_models' | 'offline';
  reachable: boolean;
  baseUrl: string;
  installedModels: Array<{ name: string; size: number; details?: { parameter_size?: string; quantization_level?: string } }>;
  configuredModels?: {
    primary: { name: string; installed: boolean };
    verification: { name: string; installed: boolean };
    fallback: { name: string; installed: boolean };
    embedding: { name: string; installed: boolean };
  };
  missingRequiredModels: string[];
  networkTopology?: {
    backendHostType: 'cloud_container' | 'local';
    targetIsLoopback: boolean;
    warning?: string;
  };
  failureCategory?: string;
  serverAuthConfigured?: boolean;
  error?: string;
  setupInstructions: string[];
}

interface OllamaTestResponse {
  health: OllamaHealth;
  generationTest: {
    attempted: boolean;
    ok: boolean;
    model?: string;
    durationMs?: number;
    responsePreview?: string;
    error?: string;
  };
}

export function SettingsPage() {
  const { user, logout, refreshUser, refreshSettings, applyTheme } = useAuth();
  const [searchParams] = useSearchParams();
  const queryClient = useQueryClient();

  const initialTab = (searchParams.get('tab') as SettingsTab) || 'general';
  const [activeTab, setActiveTab] = useState<SettingsTab>(initialTab);
  const [form, setForm] = useState<UserSettings | null>(null);
  const [saveFeedback, setSaveFeedback] = useState<{ ok: boolean; text: string } | null>(null);
  const [showLogoutConfirm, setShowLogoutConfirm] = useState(false);

  // Account & Password state
  const [username, setUsername] = useState(user?.username || '');
  const [email, setEmail] = useState(user?.email || '');
  const [avatarUrl, setAvatarUrl] = useState(user?.avatar_url || '');
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');

  useEffect(() => {
    const t = searchParams.get('tab') as SettingsTab | null;
    if (t) setActiveTab(t);
  }, [searchParams]);

  const settingsQuery = useQuery({
    queryKey: ['settings-full'],
    queryFn: () => apiFetch<SettingsPayload>('/api/settings'),
  });

  const sessionsQuery = useQuery({
    queryKey: ['auth-sessions'],
    queryFn: () =>
      apiFetch<{
        sessions: Array<{ id: string; user_agent: string | null; ip_address: string | null; created_at: string; revoked_at: string | null; is_current: boolean }>;
      }>('/api/auth/sessions'),
    enabled: activeTab === 'security',
  });

  const ollamaQuery = useQuery({
    queryKey: [
      'ollama-health-detail',
      form?.ollama_base_url,
      form?.primary_model,
      form?.verification_model,
      form?.fallback_model,
      form?.embedding_model,
    ],
    queryFn: () => {
      const params = new URLSearchParams();
      if (form?.ollama_base_url) params.set('baseUrl', form.ollama_base_url);
      if (form?.primary_model) params.set('primary', form.primary_model);
      if (form?.verification_model) params.set('verification', form.verification_model);
      if (form?.fallback_model) params.set('fallback', form.fallback_model);
      if (form?.embedding_model) params.set('embedding', form.embedding_model);
      return apiFetch<OllamaHealth>(`/api/settings/ollama-health?${params.toString()}`);
    },
    enabled: (activeTab === 'ai' || activeTab === 'support') && Boolean(form),
  });

  const ollamaTestMutation = useMutation({
    mutationFn: () =>
      apiFetch<OllamaTestResponse>('/api/settings/ollama-test', {
        method: 'POST',
        body: JSON.stringify({
          baseUrl: form?.ollama_base_url,
          primary_model: form?.primary_model,
          verification_model: form?.verification_model,
          fallback_model: form?.fallback_model,
          embedding_model: form?.embedding_model,
        }),
      }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['ollama-health'] });
      void queryClient.invalidateQueries({ queryKey: ['ollama-health-detail'] });
    },
  });

  useEffect(() => {
    if (settingsQuery.data?.settings && !form) {
      setForm(settingsQuery.data.settings);
    }
  }, [settingsQuery.data, form]);

  useEffect(() => {
    if (user) {
      setUsername(user.username);
      setEmail(user.email);
      setAvatarUrl(user.avatar_url || '');
    }
  }, [user]);

  const saveMutation = useMutation({
    mutationFn: (payload: UserSettings) =>
      apiFetch<{ settings: UserSettings }>('/api/settings', {
        method: 'PUT',
        body: JSON.stringify(payload),
      }),
    onSuccess: async (data) => {
      setForm(data.settings);
      applyTheme(data.settings.theme);
      await refreshSettings();
      await queryClient.invalidateQueries({ queryKey: ['settings-full'] });
      await queryClient.invalidateQueries({ queryKey: ['ollama-health'] });
      setSaveFeedback({ ok: true, text: 'Settings saved to database.' });
      setTimeout(() => setSaveFeedback(null), 3000);
    },
    onError: (err) => {
      setSaveFeedback({ ok: false, text: err instanceof Error ? err.message : 'Failed to save settings' });
    },
  });

  const resetMutation = useMutation({
    mutationFn: () => apiFetch<{ settings: UserSettings }>('/api/settings/reset', { method: 'POST' }),
    onSuccess: async (data) => {
      setForm(data.settings);
      applyTheme(data.settings.theme);
      await refreshSettings();
      setSaveFeedback({ ok: true, text: 'Settings reset to defaults.' });
      setTimeout(() => setSaveFeedback(null), 3000);
    },
  });

  const evalMutation = useMutation({
    mutationFn: () => apiFetch<{ results: Array<Record<string, unknown>> }>('/api/settings/run-evaluation', { method: 'POST' }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['settings-full'] });
    },
  });

  const revokeSessionMutation = useMutation({
    mutationFn: (sessionId: string) => apiFetch(`/api/auth/sessions/${sessionId}/revoke`, { method: 'POST' }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['auth-sessions'] });
      setSaveFeedback({ ok: true, text: 'Session revoked.' });
    },
  });

  const handleSaveProfile = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await apiFetch('/api/auth/profile', {
        method: 'PATCH',
        body: JSON.stringify({ username, email, avatar_url: avatarUrl || null }),
      });
      await refreshUser();
      setSaveFeedback({ ok: true, text: 'Profile updated.' });
    } catch (err) {
      setSaveFeedback({ ok: false, text: err instanceof Error ? err.message : 'Profile update failed' });
    }
  };

  const handleChangePassword = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      const res = await apiFetch<{ message: string }>('/api/auth/change-password', {
        method: 'POST',
        body: JSON.stringify({ currentPassword, newPassword }),
      });
      setCurrentPassword('');
      setNewPassword('');
      setSaveFeedback({ ok: true, text: res.message });
      void queryClient.invalidateQueries({ queryKey: ['auth-sessions'] });
    } catch (err) {
      setSaveFeedback({ ok: false, text: err instanceof Error ? err.message : 'Password change failed' });
    }
  };

  const handleDownloadReport = () => {
    const evals = settingsQuery.data?.evaluationRuns || [];
    const execs = settingsQuery.data?.recentExecutions || [];
    const lines = [
      '# DocuMind AI – CA4 Project Technical Report & Evaluation Evidence',
      '',
      '## 1. Project Overview',
      '- Title: DocuMind AI – Multi-Model Generative AI Platform for Intelligent Document Understanding, Verification and Automation',
      '- Architecture: React + TypeScript + Vite + Tailwind CSS + React Flow (2D) | Express + TypeScript + SQLite (WAL) | Ollama Multi-Model Gateway',
      '- Grounding Policy: Strictly private document-only Hybrid RAG (Lexical + TF-IDF + Ollama Embeddings) with deterministic abstention and prompt-injection defense.',
      '',
      '## 2. Three Distinct Ollama Models',
      `- Primary Model: ${form?.primary_model || 'llama3.2:3b'} (Document QA, summarization, structured JSON extraction)`,
      `- Verification Model: ${form?.verification_model || 'qwen2.5:3b'} (Independent claim-vs-evidence verification and disagreement auditing)`,
      `- Fallback Model: ${form?.fallback_model || 'gemma3:4b'} (Schema repair, timeout fallback, secondary checks)`,
      `- Embedding Model: ${form?.embedding_model || 'nomic-embed-text'}`,
      '',
      '## 3. Mandatory 10 Evaluation Tasks Results',
      ...evals.map(
        (ev) =>
          `### Task ${ev.task_number}: ${ev.task_name} [${ev.status}]\n- Input: ${ev.test_input}\n- Expected: ${ev.expected_behavior}\n- Actual: ${ev.actual_behavior}\n- Explanation: ${ev.explanation}\n`
      ),
      '## 4. Recent Model Execution Logs',
      ...execs.slice(0, 10).map((ex) => `- ${ex.created_at} | ${ex.stage} | ${ex.model_name} | ${ex.validation_outcome} | ${ex.duration_ms}ms`),
    ];
    const blob = new Blob([lines.join('\n')], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'DocuMind_AI_CA4_Report.md';
    a.click();
    URL.revokeObjectURL(url);
  };

  const tabs: Array<{ id: SettingsTab; label: string }> = [
    { id: 'general', label: 'General' },
    { id: 'ai', label: 'AI & Model' },
    { id: 'processing', label: 'Document Processing' },
    { id: 'graph', label: 'Graph' },
    { id: 'notifications', label: 'Notifications' },
    { id: 'appearance', label: 'Appearance' },
    { id: 'security', label: 'Security & Privacy' },
    { id: 'account', label: 'Account' },
    { id: 'support', label: 'Help, CA4 Eval & Support' },
  ];

  if (!form) {
    return <div className="p-8 text-sm text-slate-500">Loading settings...</div>;
  }

  return (
    <div className="max-w-6xl mx-auto grid grid-cols-1 lg:grid-cols-12 gap-6">
      {/* Left Settings Menu + Logout at Bottom */}
      <div className="lg:col-span-3 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-3 flex flex-col justify-between h-fit lg:min-h-[560px]">
        <div className="space-y-1">
          {tabs.map((tab) => (
            <button
              key={tab.id}
              type="button"
              onClick={() => setActiveTab(tab.id)}
              className={`w-full text-left px-3 py-2 rounded-lg text-xs font-medium transition-colors ${
                activeTab === tab.id
                  ? 'bg-violet-600 text-white'
                  : 'text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>

        <div className="pt-4 mt-4 border-t border-slate-200 dark:border-slate-800">
          <button
            type="button"
            onClick={() => setShowLogoutConfirm(true)}
            className="w-full flex items-center gap-2 px-3 py-2.5 rounded-lg text-xs font-medium text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/40 transition-colors"
          >
            <LogOut className="w-4 h-4" />
            <span>Logout</span>
          </button>
        </div>
      </div>

      {/* Right Settings Content */}
      <div className="lg:col-span-9 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-6 space-y-6">
        {saveFeedback && (
          <div
            className={`p-3 rounded-lg border text-xs flex items-center gap-2 ${
              saveFeedback.ok
                ? 'bg-emerald-50 dark:bg-emerald-950/40 border-emerald-200 dark:border-emerald-800 text-emerald-800 dark:text-emerald-200'
                : 'bg-red-50 dark:bg-red-950/40 border-red-200 dark:border-red-800 text-red-800 dark:text-red-200'
            }`}
          >
            {saveFeedback.ok ? <CheckCircle2 className="w-4 h-4" /> : <AlertCircle className="w-4 h-4" />}
            <span>{saveFeedback.text}</span>
          </div>
        )}

        {activeTab === 'general' && (
          <div className="space-y-4">
            <h2 className="text-base font-semibold">General Workspace Preferences</h2>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div>
                <label className="block text-xs font-medium mb-1">Workspace Name</label>
                <input
                  type="text"
                  value={form.workspace_name}
                  onChange={(e) => setForm({ ...form, workspace_name: e.target.value })}
                  className="w-full px-3 py-2 text-sm bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-700 rounded-lg"
                />
              </div>
              <div>
                <label className="block text-xs font-medium mb-1">Language</label>
                <select
                  value={form.language}
                  onChange={(e) => setForm({ ...form, language: e.target.value })}
                  className="w-full px-3 py-2 text-sm bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-700 rounded-lg"
                >
                  <option value="en">English</option>
                  <option value="es">Spanish</option>
                  <option value="fr">French</option>
                  <option value="de">German</option>
                </select>
              </div>
              <div>
                <label className="block text-xs font-medium mb-1">Default Landing Page</label>
                <select
                  value={form.default_page}
                  onChange={(e) => setForm({ ...form, default_page: e.target.value })}
                  className="w-full px-3 py-2 text-sm bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-700 rounded-lg"
                >
                  <option value="dashboard">Dashboard</option>
                  <option value="documents">My Documents</option>
                  <option value="chat">Chat AI</option>
                  <option value="graph">Global Graph Mind</option>
                </select>
              </div>
            </div>
            <div className="space-y-2.5 pt-2">
              <label className="flex items-center gap-2.5 text-sm">
                <input
                  type="checkbox"
                  checked={form.show_verification_panel}
                  onChange={(e) => setForm({ ...form, show_verification_panel: e.target.checked })}
                  className="accent-violet-600"
                />
                <span>Always show Verified Details &amp; source references panel in Chat AI</span>
              </label>
              <label className="flex items-center gap-2.5 text-sm">
                <input
                  type="checkbox"
                  checked={form.strict_grounding}
                  onChange={(e) => setForm({ ...form, strict_grounding: e.target.checked })}
                  className="accent-violet-600"
                />
                <span>Enforce strict document-only grounding &amp; abstention</span>
              </label>
            </div>
          </div>
        )}

        {activeTab === 'ai' && (
          <div className="space-y-5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="text-base font-semibold">AI &amp; Ollama Multi-Model Configuration</h2>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() =>
                    setForm({
                      ...form,
                      ollama_base_url: 'http://localhost:11434',
                      primary_model: 'llama3.2:3b',
                      verification_model: 'qwen2.5:3b',
                      fallback_model: 'gemma3:4b',
                    })
                  }
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium border border-slate-200 dark:border-slate-700 rounded-lg hover:bg-slate-50 dark:hover:bg-slate-800"
                >
                  <span>Use Local Preset (3B/4B)</span>
                </button>
                <button
                  type="button"
                  onClick={() => void ollamaQuery.refetch()}
                  disabled={ollamaQuery.isFetching}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium border border-slate-200 dark:border-slate-700 rounded-lg hover:bg-slate-50 dark:hover:bg-slate-800"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${ollamaQuery.isFetching ? 'animate-spin' : ''}`} />
                  <span>Check Health</span>
                </button>
                <button
                  type="button"
                  onClick={() => ollamaTestMutation.mutate()}
                  disabled={ollamaTestMutation.isPending}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium bg-violet-600 hover:bg-violet-700 text-white rounded-lg disabled:opacity-60"
                >
                  <Play className="w-3.5 h-3.5" />
                  <span>{ollamaTestMutation.isPending ? 'Testing...' : 'Test Tags & Generation'}</span>
                </button>
              </div>
            </div>

            {/* Live 4-State Ollama Status */}
            <div
              className={`p-4 rounded-xl border text-xs space-y-3 ${
                ollamaQuery.isFetching
                  ? 'bg-slate-50 dark:bg-slate-950 border-slate-200 dark:border-slate-800'
                  : ollamaQuery.data?.status === 'connected'
                    ? 'bg-emerald-50 dark:bg-emerald-950/30 border-emerald-200 dark:border-emerald-800'
                    : ollamaQuery.data?.status === 'missing_models'
                      ? 'bg-amber-50 dark:bg-amber-950/30 border-amber-200 dark:border-amber-800'
                      : 'bg-red-50 dark:bg-red-950/30 border-red-200 dark:border-red-800'
              }`}
            >
              <div className="flex items-center justify-between gap-2 font-semibold">
                <div className="flex items-center gap-2">
                  <Cpu className="w-4 h-4 shrink-0" />
                  <span>
                    {ollamaQuery.isLoading || ollamaQuery.isFetching
                      ? 'Checking Connection...'
                      : ollamaQuery.data?.status === 'connected'
                        ? `Connected — All 3 required models installed (${ollamaQuery.data.installedModels.length} total)`
                        : ollamaQuery.data?.status === 'missing_models'
                          ? `Missing Models (${ollamaQuery.data.missingRequiredModels.join(', ')})`
                          : `Offline: ${ollamaQuery.data?.error || 'Unable to reach Ollama server'}`}
                  </span>
                </div>
                <span className="font-mono text-[11px] opacity-80">{ollamaQuery.data?.baseUrl || form.ollama_base_url}</span>
              </div>

              {ollamaQuery.data?.networkTopology?.warning && (
                <div className="p-3 rounded-lg bg-amber-100/70 dark:bg-amber-950/60 border border-amber-300 dark:border-amber-800 text-amber-950 dark:text-amber-200 leading-relaxed space-y-2">
                  <p>{ollamaQuery.data.networkTopology.warning}</p>
                  <div className="text-[11px] space-y-1 pt-1 border-t border-amber-300/60 dark:border-amber-800/60">
                    <p className="font-semibold">Secure ways to connect your Windows PC Ollama:</p>
                    <p>1. Local Mode (Recommended): Run this DocuMind backend locally on Windows alongside <code className="font-mono">http://localhost:11434</code>.</p>
                    <p>2. Authenticated HTTPS Tunnel: Expose local Ollama via Cloudflare Tunnel (Access Service Token) or an authenticated HTTPS reverse proxy, set <code className="font-mono">OLLAMA_AUTH_TOKEN</code> in server environment secrets (never in browser code), and enter the HTTPS URL below. Never expose port 11434 publicly without authentication.</p>
                  </div>
                </div>
              )}

              {ollamaQuery.data && (
                <div className="flex flex-wrap items-center gap-3 text-[11px] text-slate-600 dark:text-slate-300">
                  <span>
                    Backend Host: <strong className="font-mono">{ollamaQuery.data.networkTopology?.backendHostType === 'cloud_container' ? 'Remote Cloud Container' : 'Local Host'}</strong>
                  </span>
                  <span>
                    Server Tunnel Auth Token: <strong className="font-mono">{ollamaQuery.data.serverAuthConfigured ? 'Configured' : 'Not set'}</strong>
                  </span>
                  {ollamaQuery.data.failureCategory && (
                    <span>
                      Failure Type: <strong className="font-mono uppercase">{ollamaQuery.data.failureCategory}</strong>
                    </span>
                  )}
                </div>
              )}

              {ollamaQuery.data?.configuredModels && (
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2">
                  {(
                    [
                      ['Primary', ollamaQuery.data.configuredModels.primary],
                      ['Verification', ollamaQuery.data.configuredModels.verification],
                      ['Fallback', ollamaQuery.data.configuredModels.fallback],
                      ['Embedding', ollamaQuery.data.configuredModels.embedding],
                    ] as const
                  ).map(([roleLabel, modelStatus]) => (
                    <div
                      key={roleLabel}
                      className="px-2.5 py-2 rounded-lg bg-white/80 dark:bg-slate-900/80 border border-slate-200/80 dark:border-slate-800 flex items-center justify-between gap-2"
                    >
                      <div className="min-w-0">
                        <p className="text-[10px] uppercase tracking-wide text-slate-500">{roleLabel}</p>
                        <p className="font-mono text-[11px] truncate">{modelStatus.name}</p>
                      </div>
                      <span
                        className={`text-[11px] font-medium shrink-0 ${
                          !ollamaQuery.data?.reachable
                            ? 'text-slate-500'
                            : modelStatus.installed
                              ? 'text-emerald-700 dark:text-emerald-400'
                              : 'text-amber-700 dark:text-amber-400'
                        }`}
                      >
                        {!ollamaQuery.data?.reachable ? 'Offline' : modelStatus.installed ? 'Ready' : 'Missing'}
                      </span>
                    </div>
                  ))}
                </div>
              )}

              {ollamaQuery.data?.installedModels.length ? (
                <div className="text-[11px] text-slate-700 dark:text-slate-300">
                  Installed via /api/tags: {ollamaQuery.data.installedModels.map((m) => m.name).join(', ')}
                </div>
              ) : (
                <pre className="whitespace-pre-wrap font-mono text-[11px] bg-white/75 dark:bg-slate-950/75 p-2.5 rounded-lg border border-slate-200 dark:border-slate-800">
                  {(ollamaQuery.data?.setupInstructions || []).join('\n')}
                </pre>
              )}

              {ollamaTestMutation.data && (
                <div className="p-2.5 rounded-lg bg-white/85 dark:bg-slate-900/85 border border-slate-200 dark:border-slate-800 text-[11px] space-y-1">
                  <p className="font-semibold">
                    Live Backend Test Result ({ollamaTestMutation.data.health.status.toUpperCase()}):
                  </p>
                  <p>
                    {ollamaTestMutation.data.generationTest.attempted
                      ? ollamaTestMutation.data.generationTest.ok
                        ? `Generation succeeded on ${ollamaTestMutation.data.generationTest.model} in ${ollamaTestMutation.data.generationTest.durationMs} ms: ${ollamaTestMutation.data.generationTest.responsePreview}`
                        : `Generation failed on ${ollamaTestMutation.data.generationTest.model}: ${ollamaTestMutation.data.generationTest.error}`
                      : `Generation skipped: ${ollamaTestMutation.data.generationTest.error}`}
                  </p>
                </div>
              )}
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div className="sm:col-span-2">
                <label className="block text-xs font-medium mb-1">Ollama Base URL (No API key required)</label>
                <input
                  type="url"
                  value={form.ollama_base_url}
                  onChange={(e) => setForm({ ...form, ollama_base_url: e.target.value })}
                  className="w-full px-3 py-2 text-sm font-mono bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-700 rounded-lg"
                />
              </div>
              <div>
                <label className="block text-xs font-medium mb-1">1. Primary Model (QA &amp; Extraction)</label>
                <input
                  type="text"
                  value={form.primary_model}
                  onChange={(e) => setForm({ ...form, primary_model: e.target.value })}
                  className="w-full px-3 py-2 text-sm font-mono bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-700 rounded-lg"
                />
              </div>
              <div>
                <label className="block text-xs font-medium mb-1">2. Verification Model (Independent Audit)</label>
                <input
                  type="text"
                  value={form.verification_model}
                  onChange={(e) => setForm({ ...form, verification_model: e.target.value })}
                  className="w-full px-3 py-2 text-sm font-mono bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-700 rounded-lg"
                />
              </div>
              <div>
                <label className="block text-xs font-medium mb-1">3. Fallback Model (Repair &amp; Backup)</label>
                <input
                  type="text"
                  value={form.fallback_model}
                  onChange={(e) => setForm({ ...form, fallback_model: e.target.value })}
                  className="w-full px-3 py-2 text-sm font-mono bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-700 rounded-lg"
                />
              </div>
              <div>
                <label className="block text-xs font-medium mb-1">Local Embedding Model</label>
                <input
                  type="text"
                  value={form.embedding_model}
                  onChange={(e) => setForm({ ...form, embedding_model: e.target.value })}
                  className="w-full px-3 py-2 text-sm font-mono bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-700 rounded-lg"
                />
              </div>
              <div>
                <label className="block text-xs font-medium mb-1">Temperature ({form.temperature})</label>
                <input
                  type="number"
                  step="0.05"
                  min="0"
                  max="1.5"
                  value={form.temperature}
                  onChange={(e) => setForm({ ...form, temperature: Number(e.target.value) })}
                  className="w-full px-3 py-2 text-sm tabular-nums bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-700 rounded-lg"
                />
              </div>
              <div>
                <label className="block text-xs font-medium mb-1">Context Window (tokens)</label>
                <input
                  type="number"
                  min="2048"
                  max="32768"
                  step="512"
                  value={form.context_window}
                  onChange={(e) => setForm({ ...form, context_window: Number(e.target.value) })}
                  className="w-full px-3 py-2 text-sm tabular-nums bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-700 rounded-lg"
                />
              </div>
              <div>
                <label className="block text-xs font-medium mb-1">Max Output Tokens</label>
                <input
                  type="number"
                  min="128"
                  max="8192"
                  value={form.max_tokens}
                  onChange={(e) => setForm({ ...form, max_tokens: Number(e.target.value) })}
                  className="w-full px-3 py-2 text-sm tabular-nums bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-700 rounded-lg"
                />
              </div>
              <div>
                <label className="block text-xs font-medium mb-1">
                  Daily Token Budget (Used today: {(settingsQuery.data?.todayTokenUsage ?? 0).toLocaleString()})
                </label>
                <input
                  type="number"
                  min="1000"
                  step="1000"
                  value={form.token_budget_daily}
                  onChange={(e) => setForm({ ...form, token_budget_daily: Number(e.target.value) })}
                  className="w-full px-3 py-2 text-sm tabular-nums bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-700 rounded-lg"
                />
              </div>
            </div>
          </div>
        )}

        {activeTab === 'processing' && (
          <div className="space-y-4">
            <h2 className="text-base font-semibold">Document Processing &amp; Chunking</h2>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              Supported formats: PDF, DOCX, TXT, RTF, ODT, MD, HTML, XLSX, XLS, ODS, CSV, PPTX, ODP, PNG, JPG, WEBP, TIFF (OCR), JSON, XML, EPUB, source code, and safe ZIP archives.
            </p>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div>
                <label className="block text-xs font-medium mb-1">Maximum Upload Size (MB)</label>
                <input
                  type="number"
                  min="1"
                  max="50"
                  value={form.max_upload_mb}
                  onChange={(e) => setForm({ ...form, max_upload_mb: Number(e.target.value) })}
                  className="w-full px-3 py-2 text-sm tabular-nums bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-700 rounded-lg"
                />
              </div>
              <div>
                <label className="block text-xs font-medium mb-1">Retrieval Top-K Chunks</label>
                <input
                  type="number"
                  min="1"
                  max="16"
                  value={form.retrieval_top_k}
                  onChange={(e) => setForm({ ...form, retrieval_top_k: Number(e.target.value) })}
                  className="w-full px-3 py-2 text-sm tabular-nums bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-700 rounded-lg"
                />
              </div>
              <div>
                <label className="block text-xs font-medium mb-1">Chunk Size (characters)</label>
                <input
                  type="number"
                  min="250"
                  max="2500"
                  step="50"
                  value={form.chunk_size}
                  onChange={(e) => setForm({ ...form, chunk_size: Number(e.target.value) })}
                  className="w-full px-3 py-2 text-sm tabular-nums bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-700 rounded-lg"
                />
              </div>
              <div>
                <label className="block text-xs font-medium mb-1">Chunk Overlap (characters)</label>
                <input
                  type="number"
                  min="0"
                  max="800"
                  step="25"
                  value={form.chunk_overlap}
                  onChange={(e) => setForm({ ...form, chunk_overlap: Number(e.target.value) })}
                  className="w-full px-3 py-2 text-sm tabular-nums bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-700 rounded-lg"
                />
              </div>
            </div>
            <label className="flex items-center gap-2.5 text-sm pt-2">
              <input
                type="checkbox"
                checked={form.ocr_enabled}
                onChange={(e) => setForm({ ...form, ocr_enabled: e.target.checked })}
                className="accent-violet-600"
              />
              <span>Enable automatic Tesseract OCR for scanned PDFs and image uploads (PNG, JPG, WEBP, TIFF)</span>
            </label>
          </div>
        )}

        {activeTab === 'graph' && (
          <div className="space-y-4">
            <h2 className="text-base font-semibold">2D Knowledge Network Graph Preferences</h2>
            <div>
              <label className="block text-xs font-medium mb-1">Default 2D Layout Algorithm</label>
              <select
                value={form.graph_layout}
                onChange={(e) => setForm({ ...form, graph_layout: e.target.value as 'force' | 'hierarchical' | 'radial' })}
                className="w-full sm:w-64 px-3 py-2 text-sm bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-700 rounded-lg"
              >
                <option value="force">2D Force-Directed Network</option>
                <option value="hierarchical">2D Hierarchical Tiers</option>
                <option value="radial">2D Radial Cluster</option>
              </select>
            </div>
            <div className="space-y-2.5 pt-2">
              <label className="flex items-center gap-2.5 text-sm">
                <input type="checkbox" checked={form.graph_show_concepts} onChange={(e) => setForm({ ...form, graph_show_concepts: e.target.checked })} className="accent-violet-600" />
                <span>Show extracted Concept nodes</span>
              </label>
              <label className="flex items-center gap-2.5 text-sm">
                <input type="checkbox" checked={form.graph_show_entities} onChange={(e) => setForm({ ...form, graph_show_entities: e.target.checked })} className="accent-violet-600" />
                <span>Show extracted Entity nodes</span>
              </label>
              <label className="flex items-center gap-2.5 text-sm">
                <input type="checkbox" checked={form.graph_show_topics} onChange={(e) => setForm({ ...form, graph_show_topics: e.target.checked })} className="accent-violet-600" />
                <span>Show inferred Topic nodes</span>
              </label>
              <label className="flex items-center gap-2.5 text-sm">
                <input type="checkbox" checked={form.graph_animate} onChange={(e) => setForm({ ...form, graph_animate: e.target.checked })} className="accent-violet-600" />
                <span>Animate active citation relationship edges</span>
              </label>
            </div>
          </div>
        )}

        {activeTab === 'notifications' && (
          <div className="space-y-4">
            <h2 className="text-base font-semibold">Notification Preferences</h2>
            <div className="space-y-3">
              <label className="flex items-center gap-2.5 text-sm">
                <input type="checkbox" checked={form.notify_upload} onChange={(e) => setForm({ ...form, notify_upload: e.target.checked })} className="accent-violet-600" />
                <span>Notify on document upload completion</span>
              </label>
              <label className="flex items-center gap-2.5 text-sm">
                <input type="checkbox" checked={form.notify_processing} onChange={(e) => setForm({ ...form, notify_processing: e.target.checked })} className="accent-violet-600" />
                <span>Notify when extraction, OCR, and indexing finish</span>
              </label>
              <label className="flex items-center gap-2.5 text-sm">
                <input type="checkbox" checked={form.notify_errors} onChange={(e) => setForm({ ...form, notify_errors: e.target.checked })} className="accent-violet-600" />
                <span>Show detailed alerts on Ollama or extraction errors</span>
              </label>
            </div>
          </div>
        )}

        {activeTab === 'appearance' && (
          <div className="space-y-4">
            <h2 className="text-base font-semibold">Appearance &amp; Theme</h2>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              {(['light', 'dark', 'system'] as const).map((mode) => (
                <button
                  key={mode}
                  type="button"
                  onClick={() => {
                    setForm({ ...form, theme: mode });
                    applyTheme(mode);
                  }}
                  className={`p-4 rounded-xl border text-left transition-colors ${
                    form.theme === mode
                      ? 'border-violet-600 bg-violet-50 dark:bg-violet-950/40'
                      : 'border-slate-200 dark:border-slate-800 hover:bg-slate-50 dark:hover:bg-slate-800'
                  }`}
                >
                  <p className="text-sm font-semibold capitalize">{mode} Theme</p>
                  <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
                    {mode === 'light' ? 'Crisp white workspace' : mode === 'dark' ? 'Deep slate workspace' : 'Match OS preference'}
                  </p>
                </button>
              ))}
            </div>
          </div>
        )}

        {activeTab === 'security' && (
          <div className="space-y-6">
            <div className="flex items-center gap-2">
              <Shield className="w-4 h-4 text-violet-600" />
              <h2 className="text-base font-semibold">Security &amp; Privacy</h2>
            </div>

            <form onSubmit={handleChangePassword} className="p-4 rounded-xl border border-slate-200 dark:border-slate-800 space-y-3">
              <div className="flex items-center gap-2 text-sm font-medium">
                <KeyRound className="w-4 h-4 text-slate-500" />
                <span>Change Password</span>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <input
                  type="password"
                  required
                  placeholder="Current password"
                  value={currentPassword}
                  onChange={(e) => setCurrentPassword(e.target.value)}
                  className="px-3 py-2 text-sm bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-700 rounded-lg"
                />
                <input
                  type="password"
                  required
                  minLength={8}
                  placeholder="New password (min 8 chars)"
                  value={newPassword}
                  onChange={(e) => setNewPassword(e.target.value)}
                  className="px-3 py-2 text-sm bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-700 rounded-lg"
                />
              </div>
              <button
                type="submit"
                className="px-4 py-2 bg-violet-600 hover:bg-violet-700 text-white text-xs font-medium rounded-lg"
              >
                Update Password
              </button>
            </form>

            <div>
              <h3 className="text-sm font-semibold mb-2">Active &amp; Recent Sessions</h3>
              <div className="border border-slate-200 dark:border-slate-800 rounded-lg overflow-hidden">
                <table className="w-full text-xs text-left">
                  <thead className="bg-slate-50 dark:bg-slate-950 border-b border-slate-200 dark:border-slate-800">
                    <tr>
                      <th className="p-2.5">Client</th>
                      <th className="p-2.5">Created</th>
                      <th className="p-2.5">Status</th>
                      <th className="p-2.5 text-right">Action</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                    {(sessionsQuery.data?.sessions || []).map((s) => (
                      <tr key={s.id}>
                        <td className="p-2.5 truncate max-w-[260px]">{s.user_agent || 'Browser session'}</td>
                        <td className="p-2.5 tabular-nums">{formatDateTime(s.created_at)}</td>
                        <td className="p-2.5">
                          {s.is_current ? 'Current session' : s.revoked_at ? 'Revoked' : 'Active'}
                        </td>
                        <td className="p-2.5 text-right">
                          {!s.is_current && !s.revoked_at ? (
                            <button
                              type="button"
                              onClick={() => revokeSessionMutation.mutate(s.id)}
                              disabled={revokeSessionMutation.isPending}
                              className="text-red-600 dark:text-red-400 hover:underline font-medium"
                            >
                              Revoke
                            </button>
                          ) : (
                            <span className="text-slate-400">—</span>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        )}

        {activeTab === 'account' && (
          <form onSubmit={handleSaveProfile} className="space-y-4">
            <div className="flex items-center gap-2">
              <User className="w-4 h-4 text-violet-600" />
              <h2 className="text-base font-semibold">Account Profile</h2>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div>
                <label className="block text-xs font-medium mb-1">Username</label>
                <input
                  type="text"
                  required
                  value={username}
                  onChange={(e) => setUsername(e.target.value)}
                  className="w-full px-3 py-2 text-sm bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-700 rounded-lg"
                />
              </div>
              <div>
                <label className="block text-xs font-medium mb-1">Email</label>
                <input
                  type="email"
                  required
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  className="w-full px-3 py-2 text-sm bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-700 rounded-lg"
                />
              </div>
              <div className="sm:col-span-2">
                <label className="block text-xs font-medium mb-1">Profile Photo URL (optional https://)</label>
                <input
                  type="url"
                  value={avatarUrl}
                  onChange={(e) => setAvatarUrl(e.target.value)}
                  placeholder="https://..."
                  className="w-full px-3 py-2 text-sm bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-700 rounded-lg"
                />
              </div>
            </div>
            <button
              type="submit"
              className="px-4 py-2 bg-violet-600 hover:bg-violet-700 text-white text-xs font-medium rounded-lg"
            >
              Update Profile
            </button>
          </form>
        )}

        {activeTab === 'support' && (
          <div className="space-y-6">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-2">
                <HelpCircle className="w-4 h-4 text-violet-600" />
                <h2 className="text-base font-semibold">CA4 Evaluation Suite, Audit Logs &amp; Support</h2>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => evalMutation.mutate()}
                  disabled={evalMutation.isPending}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-violet-600 hover:bg-violet-700 text-white text-xs font-medium rounded-lg"
                >
                  <Play className="w-3.5 h-3.5" />
                  <span>{evalMutation.isPending ? 'Running...' : 'Run 10 Evaluation Tasks'}</span>
                </button>
                <button
                  type="button"
                  onClick={handleDownloadReport}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 border border-slate-200 dark:border-slate-700 text-xs font-medium rounded-lg hover:bg-slate-50 dark:hover:bg-slate-800"
                >
                  <Download className="w-3.5 h-3.5" />
                  <span>Export Report (.md)</span>
                </button>
              </div>
            </div>

            {/* 10 Mandatory CA4 Evaluation Tasks Table */}
            <div className="border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden">
              <div className="px-4 py-2.5 bg-slate-50 dark:bg-slate-950 border-b border-slate-200 dark:border-slate-800 text-xs font-semibold">
                Mandatory 10 Evaluation Tasks ({settingsQuery.data?.evaluationRuns.length ?? 0} recorded)
              </div>
              {settingsQuery.data?.evaluationRuns.length ? (
                <div className="divide-y divide-slate-100 dark:divide-slate-800">
                  {settingsQuery.data.evaluationRuns.map((ev) => (
                    <div key={ev.task_number} className="p-3.5 text-xs space-y-1">
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-semibold text-slate-900 dark:text-white">
                          Task {ev.task_number}: {ev.task_name}
                        </span>
                        <span
                          className={`font-mono font-semibold ${
                            ev.status === 'PASS' ? 'text-emerald-600 dark:text-emerald-400' : 'text-red-600 dark:text-red-400'
                          }`}
                        >
                          {ev.status}
                        </span>
                      </div>
                      <p className="text-slate-600 dark:text-slate-300">Actual: {ev.actual_behavior}</p>
                      <p className="text-slate-500 dark:text-slate-400">{ev.explanation}</p>
                    </div>
                  ))}
                </div>
              ) : (
                <div className="p-6 text-center text-xs text-slate-500">
                  Click &ldquo;Run 10 Evaluation Tasks&rdquo; above to execute live verification checks and persist database evidence.
                </div>
              )}
            </div>

            {/* Model Execution Telemetry */}
            <div className="border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden">
              <div className="px-4 py-2.5 bg-slate-50 dark:bg-slate-950 border-b border-slate-200 dark:border-slate-800 text-xs font-semibold">
                Recent Model Executions &amp; Audit Trail
              </div>
              {settingsQuery.data?.recentExecutions.length ? (
                <div className="overflow-x-auto">
                  <table className="w-full text-xs text-left">
                    <thead className="border-b border-slate-200 dark:border-slate-800 text-slate-500">
                      <tr>
                        <th className="p-2.5">Stage</th>
                        <th className="p-2.5">Model</th>
                        <th className="p-2.5">Outcome</th>
                        <th className="p-2.5 text-right">Tokens</th>
                        <th className="p-2.5 text-right">Duration</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                      {settingsQuery.data.recentExecutions.slice(0, 8).map((ex) => (
                        <tr key={ex.id}>
                          <td className="p-2.5">{ex.stage}</td>
                          <td className="p-2.5 font-mono">{ex.model_name}</td>
                          <td className="p-2.5">{ex.validation_outcome}</td>
                          <td className="p-2.5 text-right tabular-nums">
                            {ex.prompt_tokens + ex.completion_tokens} ({ex.token_source})
                          </td>
                          <td className="p-2.5 text-right tabular-nums">{ex.duration_ms} ms</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : (
                <div className="p-4 text-xs text-slate-500">No model executions recorded yet.</div>
              )}
            </div>

            <div className="p-4 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-xs space-y-2 text-slate-600 dark:text-slate-300">
              <p className="font-semibold text-slate-900 dark:text-white">About DocuMind AI &amp; ByteXL Nimbus Deployment Notes</p>
              <p>
                DocuMind AI runs an authenticated full-stack Express + SQLite persistence layer and connects to a local or reachable Ollama server via <code className="font-mono">OLLAMA_BASE_URL</code> without mandatory paid API keys.
              </p>
              <p>
                Deployment limitation check: A cloud container (such as ByteXL Nimbus or AI Studio Preview) cannot reach <code className="font-mono">127.0.0.1:11434</code> on a developer laptop unless Ollama is either co-hosted inside the Nimbus container/sidecar with sufficient RAM/VRAM or exposed over an authenticated HTTPS tunnel and configured in AI &amp; Model settings.
              </p>
            </div>
          </div>
        )}

        {/* Save Changes & Reset to Default Bar */}
        {['general', 'ai', 'processing', 'graph', 'notifications', 'appearance'].includes(activeTab) && (
          <div className="pt-4 border-t border-slate-200 dark:border-slate-800 flex flex-wrap items-center justify-end gap-3">
            <button
              type="button"
              onClick={() => resetMutation.mutate()}
              disabled={resetMutation.isPending}
              className="inline-flex items-center gap-1.5 px-4 py-2 border border-slate-200 dark:border-slate-700 text-xs font-medium rounded-lg hover:bg-slate-50 dark:hover:bg-slate-800"
            >
              <RotateCcw className="w-3.5 h-3.5" />
              <span>Reset to Default</span>
            </button>
            <button
              type="button"
              onClick={() => saveMutation.mutate(form)}
              disabled={saveMutation.isPending}
              className="inline-flex items-center gap-1.5 px-4 py-2 bg-violet-600 hover:bg-violet-700 text-white text-xs font-medium rounded-lg disabled:opacity-60"
            >
              <Save className="w-3.5 h-3.5" />
              <span>{saveMutation.isPending ? 'Saving...' : 'Save Changes'}</span>
            </button>
          </div>
        )}
      </div>

      {/* Logout Confirmation Modal */}
      {showLogoutConfirm && (
        <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4">
          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl max-w-sm w-full p-6 space-y-4">
            <h3 className="text-base font-semibold">Confirm Logout</h3>
            <p className="text-sm text-slate-600 dark:text-slate-300">
              End your current authenticated session and return to the sign-in screen?
            </p>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setShowLogoutConfirm(false)}
                className="px-4 py-2 text-xs font-medium border border-slate-200 dark:border-slate-700 rounded-lg"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => {
                  setShowLogoutConfirm(false);
                  void logout();
                }}
                className="px-4 py-2 text-xs font-medium bg-red-600 hover:bg-red-700 text-white rounded-lg"
              >
                Logout
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
