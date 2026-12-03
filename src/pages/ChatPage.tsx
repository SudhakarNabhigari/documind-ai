import React, { useEffect, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Copy,
  Edit3,
  ExternalLink,
  FileText,
  Loader2,
  MessageSquarePlus,
  Network,
  RefreshCw,
  Send,
  Settings,
  ShieldAlert,
  Square,
  Trash2,
} from 'lucide-react';
import { apiFetch, formatDateTime } from '../lib/api';

interface Conversation {
  id: string;
  title: string;
  scoped_document_id: string | null;
  scoped_document_name: string | null;
  updated_at: string;
  message_count: number;
}

interface Citation {
  id?: string;
  document_id: string;
  document_name: string;
  source_location: string;
  location_index: number;
  excerpt: string;
  relevance_score: number;
  fact_type: string;
}

interface VerificationInfo {
  primary_model: string;
  verification_model: string;
  fallback_model: string | null;
  primary_summary: string;
  verification_summary: string;
  agreement_status: string;
  verification_status: string;
  discrepancies: string[];
  extracted_facts: Array<{
    fact: string;
    document_id: string;
    document_name: string;
    source_location: string;
    excerpt: string;
  }>;
  fallback_used: number | boolean;
}

interface ChatMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  verification_status?: string;
  agreement_status?: string;
  model_used?: string;
  duration_ms?: number;
  prompt_tokens_est?: number;
  completion_tokens_est?: number;
  is_abstained?: number;
  error_message?: string | null;
  created_at: string;
  citations?: Citation[];
  verification?: VerificationInfo | null;
}

const EMPTY_MESSAGES: ChatMessage[] = [];

function parseErrorClassification(msg: ChatMessage): {
  categoryLabel: string;
  badgeClass: string;
} {
  const raw = msg.error_message || '';
  if (/^\[CONNECTION\]/i.test(raw) || /ECONNREFUSED|ENOTFOUND|cannot reach|unreachable/i.test(raw)) {
    return {
      categoryLabel: 'Connection Error',
      badgeClass: 'bg-red-100 text-red-800 dark:bg-red-950/60 dark:text-red-300',
    };
  }
  if (/^\[MISSING_MODEL\]/i.test(raw) || /not installed|HTTP 404/i.test(raw)) {
    return {
      categoryLabel: 'Missing Model',
      badgeClass: 'bg-amber-100 text-amber-800 dark:bg-amber-950/60 dark:text-amber-300',
    };
  }
  if (/^\[TIMEOUT\]/i.test(raw) || /timed?\s*out/i.test(raw)) {
    return {
      categoryLabel: 'Request Timeout',
      badgeClass: 'bg-amber-100 text-amber-800 dark:bg-amber-950/60 dark:text-amber-300',
    };
  }
  if (/^\[INVALID_URL\]/i.test(raw)) {
    return {
      categoryLabel: 'Invalid Ollama URL',
      badgeClass: 'bg-red-100 text-red-800 dark:bg-red-950/60 dark:text-red-300',
    };
  }
  if (msg.verification_status === 'BUDGET_EXCEEDED') {
    return {
      categoryLabel: 'Token Budget Limit',
      badgeClass: 'bg-amber-100 text-amber-800 dark:bg-amber-950/60 dark:text-amber-300',
    };
  }
  return {
    categoryLabel: 'Generation Failure',
    badgeClass: 'bg-amber-100 text-amber-800 dark:bg-amber-950/60 dark:text-amber-300',
  };
}

export function ChatPage() {
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const queryClient = useQueryClient();

  const [activeConvId, setActiveConvId] = useState<string | null>(searchParams.get('conversation'));
  const [selectedMessageId, setSelectedMessageId] = useState<string | null>(null);
  const [queryInput, setQueryInput] = useState('');
  const [scopedDocId, setScopedDocId] = useState<string>('');
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameText, setRenameText] = useState('');
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [askError, setAskError] = useState<string | null>(null);
  const [isGenerating, setIsGenerating] = useState(false);

  const abortControllerRef = useRef<AbortController | null>(null);
  const messagesEndRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const paramConv = searchParams.get('conversation');
    if (paramConv) setActiveConvId(paramConv);
  }, [searchParams]);

  const convsQuery = useQuery({
    queryKey: ['conversations'],
    queryFn: () => apiFetch<{ conversations: Conversation[] }>('/api/chat/conversations'),
  });

  const docsQuery = useQuery({
    queryKey: ['documents-for-chat'],
    queryFn: () => apiFetch<{ documents: Array<{ id: string; original_filename: string; indexing_status: string }> }>('/api/documents?status=completed'),
  });

  const indexedDocs = (docsQuery.data?.documents || []).filter((d) => d.indexing_status === 'indexed');

  useEffect(() => {
    if (!activeConvId && convsQuery.data?.conversations.length) {
      const firstId = convsQuery.data.conversations[0].id;
      setActiveConvId(firstId);
      setSearchParams({ conversation: firstId });
    }
  }, [activeConvId, convsQuery.data, setSearchParams]);

  const messagesQuery = useQuery({
    queryKey: ['chat-messages', activeConvId],
    queryFn: () =>
      apiFetch<{ conversation: Conversation; messages: ChatMessage[] }>(
        `/api/chat/conversations/${activeConvId}/messages`
      ),
    enabled: Boolean(activeConvId),
  });

  const messages = messagesQuery.data?.messages ?? EMPTY_MESSAGES;

  useEffect(() => {
    const assistantMessages = messages.filter((m) => m.role === 'assistant');
    if (assistantMessages.length > 0) {
      const stillExists = assistantMessages.some((m) => m.id === selectedMessageId);
      if (!stillExists) {
        setSelectedMessageId(assistantMessages[assistantMessages.length - 1].id);
      }
    } else {
      setSelectedMessageId(null);
    }
  }, [messages, selectedMessageId]);

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages.length]);

  const createConvMutation = useMutation({
    mutationFn: (docId?: string) =>
      apiFetch<{ conversation: Conversation }>('/api/chat/conversations', {
        method: 'POST',
        body: JSON.stringify({ scopedDocumentId: docId || null }),
      }),
    onSuccess: (data) => {
      setActiveConvId(data.conversation.id);
      setSearchParams({ conversation: data.conversation.id });
      void queryClient.invalidateQueries({ queryKey: ['conversations'] });
    },
  });

  const renameMutation = useMutation({
    mutationFn: ({ id, title }: { id: string; title: string }) =>
      apiFetch(`/api/chat/conversations/${id}`, {
        method: 'PATCH',
        body: JSON.stringify({ title }),
      }),
    onSuccess: () => {
      setRenamingId(null);
      void queryClient.invalidateQueries({ queryKey: ['conversations'] });
    },
  });

  const deleteConvMutation = useMutation({
    mutationFn: (id: string) => apiFetch(`/api/chat/conversations/${id}`, { method: 'DELETE' }),
    onSuccess: (_d, deletedId) => {
      if (activeConvId === deletedId) {
        setActiveConvId(null);
        setSearchParams({});
      }
      void queryClient.invalidateQueries({ queryKey: ['conversations'] });
      void queryClient.invalidateQueries({ queryKey: ['dashboard-summary'] });
    },
  });

  const handleStopGeneration = () => {
    abortControllerRef.current?.abort();
    abortControllerRef.current = null;
    setIsGenerating(false);
  };

  const handleSendQuery = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = queryInput.trim();
    if (!trimmed || isGenerating) return;

    setAskError(null);
    setIsGenerating(true);

    let targetConvId = activeConvId;
    try {
      if (!targetConvId) {
        const created = await apiFetch<{ conversation: Conversation }>('/api/chat/conversations', {
          method: 'POST',
          body: JSON.stringify({ scopedDocumentId: scopedDocId || null }),
        });
        targetConvId = created.conversation.id;
        setActiveConvId(targetConvId);
        setSearchParams({ conversation: targetConvId });
      }

      const controller = new AbortController();
      abortControllerRef.current = controller;

      setQueryInput('');
      const res = await apiFetch<{ assistantMessageId: string }>(
        `/api/chat/conversations/${targetConvId}/ask`,
        {
          method: 'POST',
          body: JSON.stringify({
            query: trimmed,
            scopedDocumentId: scopedDocId ? scopedDocId : undefined,
          }),
          signal: controller.signal,
        }
      );

      setSelectedMessageId(res.assistantMessageId);
      await queryClient.invalidateQueries({ queryKey: ['chat-messages', targetConvId] });
      await queryClient.invalidateQueries({ queryKey: ['conversations'] });
      await queryClient.invalidateQueries({ queryKey: ['dashboard-summary'] });
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        setAskError('Generation stopped by user.');
      } else {
        setAskError(err instanceof Error ? err.message : 'Failed to process query');
      }
    } finally {
      abortControllerRef.current = null;
      setIsGenerating(false);
    }
  };

  const handleRegenerate = async (messageId: string) => {
    if (isGenerating) return;
    setAskError(null);
    setIsGenerating(true);
    try {
      const controller = new AbortController();
      abortControllerRef.current = controller;
      const res = await apiFetch<{ assistantMessageId: string }>(
        `/api/chat/messages/${messageId}/regenerate`,
        { method: 'POST', signal: controller.signal }
      );
      setSelectedMessageId(res.assistantMessageId);
      await queryClient.invalidateQueries({ queryKey: ['chat-messages', activeConvId] });
    } catch (err) {
      setAskError(err instanceof Error ? err.message : 'Failed to regenerate answer');
    } finally {
      abortControllerRef.current = null;
      setIsGenerating(false);
    }
  };

  const handleCopy = async (id: string, text: string) => {
    await navigator.clipboard.writeText(text);
    setCopiedId(id);
    setTimeout(() => setCopiedId(null), 1500);
  };

  const selectedMessage = messages.find((m) => m.id === selectedMessageId) || null;
  const primaryCitation = selectedMessage?.citations?.[0];

  return (
    <div className="max-w-[1440px] mx-auto h-[calc(100vh-8.5rem)] min-h-[580px] grid grid-cols-1 lg:grid-cols-12 gap-4">
      {/* Left: Conversations History */}
      <div className="lg:col-span-3 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl flex flex-col overflow-hidden">
        <div className="p-3.5 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-2">
          <h2 className="text-sm font-semibold text-slate-900 dark:text-white">Conversations</h2>
          <button
            type="button"
            onClick={() => createConvMutation.mutate(scopedDocId || undefined)}
            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 bg-violet-600 hover:bg-violet-700 text-white text-xs font-medium rounded-lg transition-colors whitespace-nowrap"
          >
            <MessageSquarePlus className="w-3.5 h-3.5" />
            <span>New Chat</span>
          </button>
        </div>

        <div className="p-3 border-b border-slate-100 dark:border-slate-800">
          <label className="block text-[11px] font-medium text-slate-500 dark:text-slate-400 mb-1">
            Default Search Scope
          </label>
          <select
            value={scopedDocId}
            onChange={(e) => setScopedDocId(e.target.value)}
            className="w-full px-2.5 py-1.5 text-xs bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-700 rounded-lg"
          >
            <option value="">All indexed documents ({indexedDocs.length})</option>
            {indexedDocs.map((d) => (
              <option key={d.id} value={d.id}>
                Only: {d.original_filename}
              </option>
            ))}
          </select>
        </div>

        <div className="flex-1 overflow-y-auto p-2 space-y-1">
          {convsQuery.data?.conversations.length ? (
            convsQuery.data.conversations.map((c) => {
              const isActive = c.id === activeConvId;
              return (
                <div
                  key={c.id}
                  className={`group rounded-lg p-2.5 transition-colors cursor-pointer ${
                    isActive
                      ? 'bg-violet-50 dark:bg-violet-950/50 border border-violet-200 dark:border-violet-800'
                      : 'hover:bg-slate-50 dark:hover:bg-slate-800/40 border border-transparent'
                  }`}
                  onClick={() => {
                    setActiveConvId(c.id);
                    setSearchParams({ conversation: c.id });
                  }}
                >
                  {renamingId === c.id ? (
                    <form
                      onSubmit={(e) => {
                        e.preventDefault();
                        if (renameText.trim()) renameMutation.mutate({ id: c.id, title: renameText.trim() });
                      }}
                      onClick={(e) => e.stopPropagation()}
                      className="flex items-center gap-1"
                    >
                      <input
                        type="text"
                        autoFocus
                        value={renameText}
                        onChange={(e) => setRenameText(e.target.value)}
                        className="flex-1 px-2 py-1 text-xs bg-white dark:bg-slate-950 border border-violet-400 rounded"
                      />
                      <button type="submit" className="text-xs text-violet-600 font-medium px-1.5">
                        Save
                      </button>
                    </form>
                  ) : (
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <p className="text-xs font-medium text-slate-900 dark:text-white truncate">{c.title}</p>
                        <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5 tabular-nums">
                          {c.message_count} msgs · {formatDateTime(c.updated_at)}
                        </p>
                      </div>
                      <div
                        className="flex items-center gap-1 opacity-0 group-hover:opacity-100 transition-opacity shrink-0"
                        onClick={(e) => e.stopPropagation()}
                      >
                        <button
                          type="button"
                          onClick={() => {
                            setRenamingId(c.id);
                            setRenameText(c.title);
                          }}
                          className="p-1 rounded hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-500"
                          title="Rename conversation"
                        >
                          <Edit3 className="w-3 h-3" />
                        </button>
                        <button
                          type="button"
                          onClick={() => deleteConvMutation.mutate(c.id)}
                          className="p-1 rounded hover:bg-red-100 dark:hover:bg-red-950 text-red-600"
                          title="Delete conversation"
                        >
                          <Trash2 className="w-3 h-3" />
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              );
            })
          ) : (
            <div className="p-6 text-center text-xs text-slate-400">
              No conversations yet. Ask a question to start.
            </div>
          )}
        </div>
      </div>

      {/* Center: Chat Stream & Composer */}
      <div className="lg:col-span-5 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl flex flex-col overflow-hidden">
        <div className="px-4 py-3 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-2">
          <div className="min-w-0">
            <h3 className="text-sm font-semibold text-slate-900 dark:text-white truncate">
              {messagesQuery.data?.conversation?.title || 'Document-Grounded AI Chat'}
            </h3>
            <p className="text-[11px] text-slate-500 dark:text-slate-400">
              {scopedDocId
                ? `Scoped to 1 document`
                : `Searching across all ${indexedDocs.length} indexed document(s)`}
            </p>
          </div>
        </div>

        <div className="flex-1 overflow-y-auto p-4 space-y-4">
          {indexedDocs.length === 0 ? (
            <div className="h-full flex flex-col items-center justify-center text-center p-6">
              <FileText className="w-9 h-9 text-slate-300 dark:text-slate-700" />
              <h4 className="mt-3 text-sm font-semibold text-slate-900 dark:text-white">
                No indexed documents available
              </h4>
              <p className="mt-1 text-xs text-slate-500 dark:text-slate-400 max-w-xs">
                DocuMind AI answers strictly from your uploaded documents. Upload at least one document first.
              </p>
              <button
                type="button"
                onClick={() => navigate('/documents')}
                className="mt-4 px-4 py-2 bg-violet-600 hover:bg-violet-700 text-white text-xs font-medium rounded-lg"
              >
                Upload Documents
              </button>
            </div>
          ) : messages.length === 0 ? (
            <div className="h-full flex flex-col items-center justify-center text-center p-6">
              <p className="text-sm font-medium text-slate-700 dark:text-slate-200">
                Ask any question about your {indexedDocs.length} indexed document(s)
              </p>
              <p className="mt-1 text-xs text-slate-500 dark:text-slate-400 max-w-sm">
                Every query runs Hybrid RAG retrieval, primary Ollama synthesis, structured schema validation, and independent verification.
              </p>
            </div>
          ) : (
            messages.map((msg) => {
              const isUser = msg.role === 'user';
              const isSelected = msg.id === selectedMessageId;
              return (
                <div
                  key={msg.id}
                  onClick={() => !isUser && setSelectedMessageId(msg.id)}
                  className={`rounded-xl p-3.5 border transition-colors ${
                    isUser
                      ? 'bg-violet-600 text-white border-violet-600 ml-8'
                      : isSelected
                        ? 'bg-violet-50/60 dark:bg-violet-950/30 border-violet-300 dark:border-violet-700 mr-2 cursor-pointer'
                        : 'bg-slate-50 dark:bg-slate-950 border-slate-200 dark:border-slate-800 mr-2 cursor-pointer'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2 mb-1.5 text-[11px]">
                    <span className={isUser ? 'text-violet-100 font-medium' : 'text-slate-500 dark:text-slate-400 font-medium'}>
                      {isUser ? 'You' : `DocuMind AI · ${msg.model_used || 'pipeline'}`}
                    </span>
                    {!isUser && msg.verification_status && (
                      <span
                        className={`font-medium ${
                          msg.verification_status === 'VERIFIED'
                            ? 'text-emerald-700 dark:text-emerald-400'
                            : msg.verification_status === 'CONTRADICTED' || msg.verification_status === 'BLOCKED_BY_GUARD'
                              ? 'text-red-600 dark:text-red-400'
                              : 'text-amber-700 dark:text-amber-400'
                        }`}
                      >
                        {msg.verification_status}
                      </span>
                    )}
                  </div>

                  <p className={`text-sm leading-relaxed whitespace-pre-wrap ${isUser ? 'text-white' : 'text-slate-800 dark:text-slate-200'}`}>
                    {msg.content}
                  </p>

                  {!isUser && (msg.verification_status === 'OLLAMA_UNAVAILABLE' || msg.verification_status === 'BUDGET_EXCEEDED') && (() => {
                    const errMeta = parseErrorClassification(msg);
                    return (
                      <div className="mt-3 p-2.5 rounded-lg bg-white dark:bg-slate-900 border border-red-200/80 dark:border-red-900/60 text-xs space-y-2">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className={`px-2 py-0.5 rounded font-medium text-[11px] ${errMeta.badgeClass}`}>
                            {errMeta.categoryLabel}
                          </span>
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              navigate('/settings?tab=ai');
                            }}
                            className="inline-flex items-center gap-1 text-[11px] font-semibold text-violet-600 dark:text-violet-400 hover:underline"
                          >
                            <Settings className="w-3 h-3" />
                            <span>Configure Ollama</span>
                          </button>
                        </div>
                        {msg.error_message && (
                          <p className="text-[11px] font-mono text-slate-600 dark:text-slate-400 break-words">
                            {msg.error_message}
                          </p>
                        )}
                      </div>
                    );
                  })()}

                  {!isUser && msg.citations && msg.citations.length > 0 && (
                    <div className="mt-3 pt-2.5 border-t border-slate-200/80 dark:border-slate-800 space-y-1.5">
                      <p className="text-[11px] font-semibold text-slate-600 dark:text-slate-300">
                        Cited Sources ({msg.citations.length})
                      </p>
                      {msg.citations.slice(0, 3).map((cit, i) => (
                        <div key={cit.id || i} className="text-xs text-slate-600 dark:text-slate-300 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg p-2">
                          <div className="flex items-center justify-between gap-2 font-medium text-slate-900 dark:text-white">
                            <span className="truncate">{cit.document_name}</span>
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                navigate(`/documents?preview=${encodeURIComponent(cit.document_id)}&page=${cit.location_index}`);
                              }}
                              className="inline-flex items-center gap-1 text-[11px] font-mono text-violet-600 dark:text-violet-400 hover:underline shrink-0"
                              title={`Open ${cit.document_name} at ${cit.source_location}`}
                            >
                              <span>{cit.source_location}</span>
                              <ExternalLink className="w-3 h-3" />
                            </button>
                          </div>
                          <p className="mt-1 text-[11px] text-slate-500 dark:text-slate-400 line-clamp-2">
                            &ldquo;{cit.excerpt}&rdquo;
                          </p>
                        </div>
                      ))}
                    </div>
                  )}

                  {!isUser && (
                    <div className="mt-2.5 flex items-center gap-3 text-[11px] text-slate-500 dark:text-slate-400">
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          void handleCopy(msg.id, msg.content);
                        }}
                        className="inline-flex items-center gap-1 hover:text-slate-900 dark:hover:text-white"
                      >
                        {copiedId === msg.id ? <Check className="w-3 h-3 text-emerald-600" /> : <Copy className="w-3 h-3" />}
                        <span>{copiedId === msg.id ? 'Copied' : 'Copy'}</span>
                      </button>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          void handleRegenerate(msg.id);
                        }}
                        className="inline-flex items-center gap-1 hover:text-slate-900 dark:hover:text-white"
                      >
                        <RefreshCw className="w-3 h-3" />
                        <span>Regenerate</span>
                      </button>
                      {msg.duration_ms !== undefined && (
                        <span className="ml-auto tabular-nums">{msg.duration_ms} ms</span>
                      )}
                    </div>
                  )}
                </div>
              );
            })
          )}
          <div ref={messagesEndRef} />
        </div>

        {askError && (
          <div className="mx-4 mb-2 p-2.5 rounded-lg bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-800 text-xs text-red-700 dark:text-red-300">
            {askError}
          </div>
        )}

        <form onSubmit={handleSendQuery} className="p-3 border-t border-slate-200 dark:border-slate-800 flex items-center gap-2">
          <input
            type="text"
            value={queryInput}
            onChange={(e) => setQueryInput(e.target.value)}
            placeholder="Ask a question grounded in your uploaded documents..."
            disabled={isGenerating}
            className="flex-1 px-3.5 py-2.5 text-sm bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-700 rounded-lg focus:outline-none focus:ring-2 focus:ring-violet-600 disabled:opacity-60"
          />
          {isGenerating ? (
            <button
              type="button"
              onClick={handleStopGeneration}
              className="inline-flex items-center gap-1.5 px-3.5 py-2.5 bg-red-600 hover:bg-red-700 text-white text-xs font-medium rounded-lg"
            >
              <Square className="w-3.5 h-3.5" />
              <span>Stop</span>
            </button>
          ) : (
            <button
              type="submit"
              disabled={!queryInput.trim() || indexedDocs.length === 0}
              className="inline-flex items-center gap-1.5 px-4 py-2.5 bg-violet-600 hover:bg-violet-700 disabled:opacity-50 text-white text-xs font-medium rounded-lg"
            >
              <Send className="w-3.5 h-3.5" />
              <span>Ask</span>
            </button>
          )}
        </form>

        {isGenerating && (
          <div className="px-4 pb-3 flex items-center gap-2 text-xs text-violet-600 dark:text-violet-400">
            <Loader2 className="w-3.5 h-3.5 animate-spin" />
            <span>Running Hybrid RAG retrieval, primary synthesis, and independent verification...</span>
          </div>
        )}
      </div>

      {/* Right: Verified Details Panel */}
      <div className="lg:col-span-4 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl flex flex-col overflow-hidden">
        <div className="p-3.5 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
          <h3 className="text-sm font-semibold text-slate-900 dark:text-white">Verified Details</h3>
          {selectedMessage?.verification_status && (
            <span className="text-xs font-medium text-violet-700 dark:text-violet-300">
              {selectedMessage.verification_status}
            </span>
          )}
        </div>

        <div className="flex-1 overflow-y-auto p-4 space-y-4">
          {!selectedMessage ? (
            <div className="h-full flex flex-col items-center justify-center text-center p-4 text-xs text-slate-400">
              Select an AI response to inspect extracted facts, source excerpts, primary vs. verification model comparison, and graph verification.
            </div>
          ) : (
            <>
              {/* Verification & Agreement Summary */}
              <div className="p-3.5 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 space-y-2">
                <div className="flex items-center justify-between text-xs">
                  <span className="font-medium text-slate-500">Verification Status</span>
                  <span className="inline-flex items-center gap-1 font-semibold text-slate-900 dark:text-white">
                    {selectedMessage.verification_status === 'VERIFIED' ? (
                      <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600" />
                    ) : selectedMessage.verification_status === 'CONTRADICTED' ? (
                      <ShieldAlert className="w-3.5 h-3.5 text-red-600" />
                    ) : (
                      <AlertTriangle className="w-3.5 h-3.5 text-amber-600" />
                    )}
                    {selectedMessage.verification_status}
                  </span>
                </div>
                <div className="flex items-center justify-between text-xs">
                  <span className="font-medium text-slate-500">Model Agreement</span>
                  <span className="font-mono text-xs text-slate-800 dark:text-slate-200">
                    {selectedMessage.agreement_status || 'N/A'}
                  </span>
                </div>
                {selectedMessage.verification && (
                  <>
                    <div className="flex items-center justify-between text-xs">
                      <span className="font-medium text-slate-500">Fallback Triggered</span>
                      <span className="font-mono text-xs text-slate-800 dark:text-slate-200">
                        {Boolean(selectedMessage.verification.fallback_used)
                          ? `Yes (${selectedMessage.verification.fallback_model || 'fallback'})`
                          : 'No'}
                      </span>
                    </div>
                    <div className="pt-2 border-t border-slate-200 dark:border-slate-800 text-xs">
                      <p className="font-medium text-slate-700 dark:text-slate-300">
                        Primary Model ({selectedMessage.verification.primary_model})
                      </p>
                      <p className="text-slate-600 dark:text-slate-400 mt-0.5">
                        {selectedMessage.verification.primary_summary}
                      </p>
                    </div>
                    <div className="pt-2 border-t border-slate-200 dark:border-slate-800 text-xs">
                      <p className="font-medium text-slate-700 dark:text-slate-300">
                        Verification Model ({selectedMessage.verification.verification_model})
                      </p>
                      <p className="text-slate-600 dark:text-slate-400 mt-0.5">
                        {selectedMessage.verification.verification_summary}
                      </p>
                    </div>
                  </>
                )}
              </div>

              {selectedMessage.error_message && (() => {
                const errMeta = parseErrorClassification(selectedMessage);
                return (
                  <div className="p-3 rounded-xl border border-red-200 dark:border-red-800 bg-red-50/70 dark:bg-red-950/30 space-y-1.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-semibold text-red-900 dark:text-red-200">
                        Diagnostic: {errMeta.categoryLabel}
                      </span>
                      <button
                        type="button"
                        onClick={() => navigate('/settings?tab=ai')}
                        className="text-[11px] font-medium text-violet-700 dark:text-violet-300 hover:underline"
                      >
                        AI Settings
                      </button>
                    </div>
                    <p className="text-[11px] font-mono text-red-800 dark:text-red-300 break-words">
                      {selectedMessage.error_message}
                    </p>
                  </div>
                );
              })()}

              {/* Discrepancies / Contradictions */}
              {selectedMessage.verification?.discrepancies && selectedMessage.verification.discrepancies.length > 0 && (
                <div className="p-3 rounded-xl border border-amber-200 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/30 space-y-1">
                  <p className="text-xs font-semibold text-amber-900 dark:text-amber-200">
                    Detected Discrepancies &amp; Contradictions
                  </p>
                  {selectedMessage.verification.discrepancies.map((d, idx) => (
                    <p key={idx} className="text-xs text-amber-800 dark:text-amber-300">
                      • {d}
                    </p>
                  ))}
                </div>
              )}

              {/* Extracted Facts */}
              {selectedMessage.verification?.extracted_facts && selectedMessage.verification.extracted_facts.length > 0 && (
                <div className="space-y-2">
                  <p className="text-xs font-semibold text-slate-700 dark:text-slate-300">
                    Extracted Facts ({selectedMessage.verification.extracted_facts.length})
                  </p>
                  {selectedMessage.verification.extracted_facts.map((fact, idx) => (
                    <div key={idx} className="p-2.5 rounded-lg border border-slate-200 dark:border-slate-800 text-xs space-y-1">
                      <p className="font-medium text-slate-900 dark:text-white">{fact.fact}</p>
                      <p className="text-[11px] text-violet-600 dark:text-violet-400">
                        {fact.document_name} · {fact.source_location}
                      </p>
                    </div>
                  ))}
                </div>
              )}

              {/* Source Citations & Excerpts */}
              {selectedMessage.citations && selectedMessage.citations.length > 0 && (
                <div className="space-y-2">
                  <p className="text-xs font-semibold text-slate-700 dark:text-slate-300">
                    Supporting Evidence &amp; Excerpts
                  </p>
                  {selectedMessage.citations.map((cit, idx) => (
                    <div key={cit.id || idx} className="p-3 rounded-lg border border-slate-200 dark:border-slate-800 space-y-1.5 text-xs">
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-semibold text-slate-900 dark:text-white truncate">
                          {cit.document_name}
                        </span>
                        <span className="font-mono text-[11px] text-violet-600 dark:text-violet-400 shrink-0">
                          {cit.source_location}
                        </span>
                      </div>
                      <p className="text-slate-600 dark:text-slate-300 leading-relaxed">
                        &ldquo;{cit.excerpt}&rdquo;
                      </p>
                      <div className="flex items-center justify-between pt-1 gap-2">
                        <span className="text-[11px] text-slate-400 tabular-nums">
                          Score: {cit.relevance_score.toFixed(2)} · {cit.fact_type}
                        </span>
                        <div className="flex items-center gap-3">
                          <button
                            type="button"
                            onClick={() =>
                              navigate(
                                `/documents?preview=${encodeURIComponent(cit.document_id)}&page=${cit.location_index}`
                              )
                            }
                            className="inline-flex items-center gap-1 text-[11px] font-medium text-slate-600 dark:text-slate-300 hover:text-violet-600 dark:hover:text-violet-400 hover:underline"
                          >
                            <ExternalLink className="w-3 h-3" />
                            <span>Open Source</span>
                          </button>
                          <button
                            type="button"
                            onClick={() =>
                              navigate(
                                `/graph?docId=${encodeURIComponent(cit.document_id)}&loc=${encodeURIComponent(cit.source_location)}&page=${cit.location_index}`
                              )
                            }
                            className="text-[11px] font-medium text-violet-600 dark:text-violet-400 hover:underline"
                          >
                            Locate in Graph
                          </button>
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </>
          )}
        </div>

        {/* VERIFY IN GLOBAL GRAPH MIND Button */}
        {primaryCitation && (
          <div className="p-3.5 border-t border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950">
            <button
              type="button"
              onClick={() =>
                navigate(
                  `/graph?docId=${encodeURIComponent(primaryCitation.document_id)}&loc=${encodeURIComponent(primaryCitation.source_location)}&page=${primaryCitation.location_index}`
                )
              }
              className="w-full py-2.5 px-4 bg-violet-600 hover:bg-violet-700 text-white text-xs font-semibold tracking-wide rounded-lg inline-flex items-center justify-center gap-2 transition-colors"
            >
              <Network className="w-4 h-4" />
              <span>VERIFY IN GLOBAL GRAPH MIND</span>
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
