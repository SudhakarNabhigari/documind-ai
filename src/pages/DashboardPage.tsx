import React, { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import {
  Activity,
  ArrowRight,
  Database,
  FileText,
  MessageSquareText,
  Search,
  Sparkles,
  Upload,
} from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import { apiFetch, formatBytes, formatDateTime } from '../lib/api';

interface DashboardSummary {
  stats: {
    totalDocuments: number;
    indexedDocuments: number;
    totalConversations: number;
    storageUsedBytes: number;
    aiQueries: number;
  };
  recentDocuments: Array<{
    id: string;
    original_filename: string;
    detected_format: string;
    file_size: number;
    page_count: number;
    processing_status: string;
    uploaded_at: string;
  }>;
  recentConversations: Array<{
    id: string;
    title: string;
    updated_at: string;
    message_count: number;
  }>;
  recentActivity: Array<{
    id: string;
    action: string;
    entity_type: string;
    status: string;
    created_at: string;
  }>;
}

interface SearchResults {
  documents: Array<{
    id: string;
    original_filename: string;
    detected_format: string;
    file_size: number;
    processing_status: string;
  }>;
  conversations: Array<{
    id: string;
    title: string;
    updated_at: string;
  }>;
}

export function DashboardPage() {
  const { user, settings } = useAuth();
  const navigate = useNavigate();
  const [searchQuery, setSearchQuery] = useState('');

  const summary = useQuery({
    queryKey: ['dashboard-summary'],
    queryFn: () => apiFetch<DashboardSummary>('/api/dashboard/summary'),
  });

  const searchResults = useQuery({
    queryKey: ['dashboard-search', searchQuery],
    queryFn: () => apiFetch<SearchResults>(`/api/dashboard/search?q=${encodeURIComponent(searchQuery)}`),
    enabled: searchQuery.trim().length > 0,
  });

  const stats = summary.data?.stats;

  return (
    <div className="max-w-7xl mx-auto space-y-6">
      {/* Welcome + Global Search */}
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-6 flex flex-col lg:flex-row lg:items-center lg:justify-between gap-5">
        <div>
          <h2 className="text-xl sm:text-2xl font-semibold text-slate-900 dark:text-white tracking-tight">
            Welcome back, {user?.username}
          </h2>
          <p className="mt-1 text-sm text-slate-500 dark:text-slate-400">
            {settings?.workspace_name || 'DocuMind Workspace'} · Private document intelligence grounded strictly in your uploaded files.
          </p>
        </div>

        <div className="w-full lg:w-96 relative">
          <Search className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2" />
          <input
            type="search"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Search documents and chats..."
            className="w-full pl-10 pr-4 py-2.5 text-sm bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-700 rounded-lg text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-violet-600"
          />
        </div>
      </div>

      {/* Live Global Search Results */}
      {searchQuery.trim().length > 0 && (
        <div className="bg-white dark:bg-slate-900 border border-violet-200 dark:border-violet-800 rounded-xl p-5 space-y-4">
          <div className="flex items-center justify-between">
            <h3 className="text-sm font-semibold text-slate-900 dark:text-white">
              Search Results for &ldquo;{searchQuery}&rdquo;
            </h3>
            <button
              type="button"
              onClick={() => setSearchQuery('')}
              className="text-xs text-violet-600 dark:text-violet-400 hover:underline"
            >
              Clear search
            </button>
          </div>
          {searchResults.isLoading ? (
            <p className="text-sm text-slate-500">Searching your workspace...</p>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div>
                <p className="text-xs font-medium text-slate-500 dark:text-slate-400 mb-2">
                  Matching Documents ({searchResults.data?.documents.length ?? 0})
                </p>
                {searchResults.data?.documents.length ? (
                  <div className="space-y-1.5">
                    {searchResults.data.documents.map((doc) => (
                      <button
                        key={doc.id}
                        type="button"
                        onClick={() => navigate(`/documents?preview=${doc.id}`)}
                        className="w-full flex items-center justify-between p-2.5 rounded-lg border border-slate-200 dark:border-slate-800 hover:bg-violet-50/50 dark:hover:bg-violet-950/30 text-left"
                      >
                        <span className="text-sm font-medium truncate">{doc.original_filename}</span>
                        <span className="text-xs text-slate-500 font-mono uppercase ml-2">{doc.detected_format}</span>
                      </button>
                    ))}
                  </div>
                ) : (
                  <p className="text-xs text-slate-400">No matching documents found.</p>
                )}
              </div>
              <div>
                <p className="text-xs font-medium text-slate-500 dark:text-slate-400 mb-2">
                  Matching Conversations ({searchResults.data?.conversations.length ?? 0})
                </p>
                {searchResults.data?.conversations.length ? (
                  <div className="space-y-1.5">
                    {searchResults.data.conversations.map((conv) => (
                      <button
                        key={conv.id}
                        type="button"
                        onClick={() => navigate(`/chat?conversation=${conv.id}`)}
                        className="w-full flex items-center justify-between p-2.5 rounded-lg border border-slate-200 dark:border-slate-800 hover:bg-violet-50/50 dark:hover:bg-violet-950/30 text-left"
                      >
                        <span className="text-sm font-medium truncate">{conv.title}</span>
                        <span className="text-xs text-slate-500 tabular-nums ml-2">{formatDateTime(conv.updated_at)}</span>
                      </button>
                    ))}
                  </div>
                ) : (
                  <p className="text-xs text-slate-400">No matching conversations found.</p>
                )}
              </div>
            </div>
          )}
        </div>
      )}

      {/* 4 Real Metric Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-slate-500 dark:text-slate-400">Total Documents</span>
            <FileText className="w-4 h-4 text-violet-600 dark:text-violet-400" />
          </div>
          <p className="mt-3 text-2xl font-semibold text-slate-900 dark:text-white tabular-nums">
            {summary.isLoading ? '—' : stats?.totalDocuments ?? 0}
          </p>
          <p className="mt-1 text-xs text-slate-500 dark:text-slate-400 tabular-nums">
            {stats?.indexedDocuments ?? 0} indexed and searchable
          </p>
        </div>

        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-slate-500 dark:text-slate-400">Total Conversations</span>
            <MessageSquareText className="w-4 h-4 text-violet-600 dark:text-violet-400" />
          </div>
          <p className="mt-3 text-2xl font-semibold text-slate-900 dark:text-white tabular-nums">
            {summary.isLoading ? '—' : stats?.totalConversations ?? 0}
          </p>
          <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">Persisted workspace threads</p>
        </div>

        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-slate-500 dark:text-slate-400">Storage Used</span>
            <Database className="w-4 h-4 text-violet-600 dark:text-violet-400" />
          </div>
          <p className="mt-3 text-2xl font-semibold text-slate-900 dark:text-white tabular-nums">
            {summary.isLoading ? '—' : formatBytes(stats?.storageUsedBytes ?? 0)}
          </p>
          <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">Isolated user file storage</p>
        </div>

        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-slate-500 dark:text-slate-400">AI Queries</span>
            <Sparkles className="w-4 h-4 text-violet-600 dark:text-violet-400" />
          </div>
          <p className="mt-3 text-2xl font-semibold text-slate-900 dark:text-white tabular-nums">
            {summary.isLoading ? '—' : stats?.aiQueries ?? 0}
          </p>
          <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">Grounded multi-model queries</p>
        </div>
      </div>

      {/* Quick Actions */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        <button
          type="button"
          onClick={() => navigate('/chat')}
          className="bg-violet-600 hover:bg-violet-700 text-white rounded-xl p-5 flex items-center justify-between transition-colors text-left"
        >
          <div>
            <p className="text-base font-semibold">AI Chat</p>
            <p className="mt-1 text-xs text-violet-100">
              Ask verified questions across all your indexed documents with citations.
            </p>
          </div>
          <ArrowRight className="w-5 h-5 shrink-0" />
        </button>

        <button
          type="button"
          onClick={() => navigate('/documents')}
          className="bg-white dark:bg-slate-900 hover:bg-violet-50/50 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-800 rounded-xl p-5 flex items-center justify-between transition-colors text-left"
        >
          <div>
            <p className="text-base font-semibold text-slate-900 dark:text-white">Upload Document</p>
            <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
              Ingest PDFs, Office files, spreadsheets, presentations, OCR images, or archives.
            </p>
          </div>
          <Upload className="w-5 h-5 text-violet-600 dark:text-violet-400 shrink-0" />
        </button>
      </div>

      {/* Recent Documents, Recent Chats, Recent Activity */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        {/* Recent Documents */}
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5">
          <div className="flex items-center justify-between mb-4">
            <h3 className="text-sm font-semibold text-slate-900 dark:text-white">Recent Documents</h3>
            <button
              type="button"
              onClick={() => navigate('/documents')}
              className="text-xs font-medium text-violet-600 dark:text-violet-400 hover:underline"
            >
              View all
            </button>
          </div>
          {summary.data?.recentDocuments.length ? (
            <div className="divide-y divide-slate-100 dark:divide-slate-800">
              {summary.data.recentDocuments.map((doc) => (
                <button
                  key={doc.id}
                  type="button"
                  onClick={() => navigate(`/documents?preview=${doc.id}`)}
                  className="w-full py-2.5 flex items-center justify-between text-left hover:bg-slate-50 dark:hover:bg-slate-800/50 px-2 -mx-2 rounded-lg transition-colors"
                >
                  <div className="min-w-0 pr-3">
                    <p className="text-sm font-medium text-slate-900 dark:text-white truncate">
                      {doc.original_filename}
                    </p>
                    <p className="text-xs text-slate-500 dark:text-slate-400 tabular-nums">
                      {doc.detected_format.toUpperCase()} · {formatBytes(doc.file_size)} · {doc.processing_status}
                    </p>
                  </div>
                  <span className="text-xs text-slate-400 shrink-0 tabular-nums">
                    {formatDateTime(doc.uploaded_at)}
                  </span>
                </button>
              ))}
            </div>
          ) : (
            <div className="py-8 text-center">
              <FileText className="w-8 h-8 text-slate-300 dark:text-slate-700 mx-auto" />
              <p className="mt-2 text-sm text-slate-600 dark:text-slate-400">No documents uploaded yet</p>
              <button
                type="button"
                onClick={() => navigate('/documents')}
                className="mt-3 text-xs font-medium text-violet-600 dark:text-violet-400 hover:underline"
              >
                Upload your first document
              </button>
            </div>
          )}
        </div>

        {/* Recent Chats */}
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5">
          <div className="flex items-center justify-between mb-4">
            <h3 className="text-sm font-semibold text-slate-900 dark:text-white">Recent Chats</h3>
            <button
              type="button"
              onClick={() => navigate('/chat')}
              className="text-xs font-medium text-violet-600 dark:text-violet-400 hover:underline"
            >
              Open Chat AI
            </button>
          </div>
          {summary.data?.recentConversations.length ? (
            <div className="divide-y divide-slate-100 dark:divide-slate-800">
              {summary.data.recentConversations.map((conv) => (
                <button
                  key={conv.id}
                  type="button"
                  onClick={() => navigate(`/chat?conversation=${conv.id}`)}
                  className="w-full py-2.5 flex items-center justify-between text-left hover:bg-slate-50 dark:hover:bg-slate-800/50 px-2 -mx-2 rounded-lg transition-colors"
                >
                  <div className="min-w-0 pr-3">
                    <p className="text-sm font-medium text-slate-900 dark:text-white truncate">
                      {conv.title}
                    </p>
                    <p className="text-xs text-slate-500 dark:text-slate-400 tabular-nums">
                      {conv.message_count} messages
                    </p>
                  </div>
                  <span className="text-xs text-slate-400 shrink-0 tabular-nums">
                    {formatDateTime(conv.updated_at)}
                  </span>
                </button>
              ))}
            </div>
          ) : (
            <div className="py-8 text-center">
              <MessageSquareText className="w-8 h-8 text-slate-300 dark:text-slate-700 mx-auto" />
              <p className="mt-2 text-sm text-slate-600 dark:text-slate-400">No conversations yet</p>
              <button
                type="button"
                onClick={() => navigate('/chat')}
                className="mt-3 text-xs font-medium text-violet-600 dark:text-violet-400 hover:underline"
              >
                Start an AI chat
              </button>
            </div>
          )}
        </div>

        {/* Recent Activity */}
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5">
          <div className="flex items-center justify-between mb-4">
            <h3 className="text-sm font-semibold text-slate-900 dark:text-white">Recent Activity</h3>
            <Activity className="w-4 h-4 text-slate-400" />
          </div>
          {summary.data?.recentActivity.length ? (
            <div className="divide-y divide-slate-100 dark:divide-slate-800">
              {summary.data.recentActivity.map((act) => (
                <div key={act.id} className="py-2.5 flex items-center justify-between gap-2">
                  <div className="min-w-0">
                    <p className="text-xs font-medium text-slate-900 dark:text-white truncate">
                      {act.action.replace(/_/g, ' ')}
                    </p>
                    <p className="text-[11px] text-slate-500 dark:text-slate-400">
                      {act.entity_type} · {act.status}
                    </p>
                  </div>
                  <span className="text-[11px] text-slate-400 shrink-0 tabular-nums">
                    {formatDateTime(act.created_at)}
                  </span>
                </div>
              ))}
            </div>
          ) : (
            <div className="py-8 text-center">
              <Activity className="w-8 h-8 text-slate-300 dark:text-slate-700 mx-auto" />
              <p className="mt-2 text-sm text-slate-600 dark:text-slate-400">No activity recorded yet</p>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
