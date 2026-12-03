import React, { useEffect, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AlertCircle,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Download,
  Eye,
  FileSpreadsheet,
  FileText,
  Loader2,
  MessageSquareText,
  RotateCw,
  Search,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { apiFetch, apiFetchBlob, formatBytes, formatDateTime, getAuthToken } from '../lib/api';

interface DocumentRow {
  id: string;
  original_filename: string;
  mime_type: string;
  detected_format: string;
  file_size: number;
  page_count: number;
  processing_status: string;
  processing_stage: string;
  extraction_status: string;
  indexing_status: string;
  ocr_used: number;
  is_scanned_pdf: number;
  ocr_progress: number;
  pages_processed: number;
  pages_failed: number;
  failed_pages_json?: string;
  error_details: string | null;
  uploaded_at: string;
  processed_at: string | null;
}

const STAGE_LABELS: Record<string, string> = {
  uploaded: 'Uploaded',
  processing: 'Processing',
  extracting: 'Extracting',
  ocr_processing: 'OCR Processing',
  chunking: 'Chunking',
  embedding: 'Embedding',
  indexing: 'Indexing',
  completed: 'Completed',
  failed: 'Failed',
};

function isDocumentActive(doc: DocumentRow): boolean {
  return (
    doc.processing_status === 'pending' ||
    doc.processing_status === 'processing' ||
    ['uploaded', 'processing', 'extracting', 'ocr_processing', 'chunking', 'embedding', 'indexing'].includes(doc.processing_stage)
  );
}

interface PreviewSegment {
  id: string;
  source_location: string;
  location_type: string;
  location_index: number;
  normalized_text: string;
  char_count: number;
}

interface PreviewData {
  document: DocumentRow;
  chunkCount: number;
  segments: PreviewSegment[];
  sheets: Array<{ name: string; rows: string[][] }>;
}

function PdfCanvasPage({ fileBlob, pageNumber }: { fileBlob: Blob; pageNumber: number }) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [renderError, setRenderError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        setRenderError(null);
        const pdfjs = await import('pdfjs-dist');
        pdfjs.GlobalWorkerOptions.workerSrc = new URL(
          'pdfjs-dist/build/pdf.worker.min.mjs',
          import.meta.url
        ).toString();
        const arrayBuf = await fileBlob.arrayBuffer();
        const doc = await pdfjs.getDocument({ data: new Uint8Array(arrayBuf) }).promise;
        const safePage = Math.max(1, Math.min(doc.numPages, pageNumber));
        const page = await doc.getPage(safePage);
        if (cancelled) return;
        const viewport = page.getViewport({ scale: 1.25 });
        const canvas = canvasRef.current;
        if (!canvas) return;
        const ctx = canvas.getContext('2d');
        if (!ctx) return;
        canvas.width = viewport.width;
        canvas.height = viewport.height;
        await page.render({ canvasContext: ctx, viewport, canvas }).promise;
      } catch (err) {
        if (!cancelled) {
          setRenderError(err instanceof Error ? err.message : 'PDF canvas render unavailable');
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [fileBlob, pageNumber]);

  if (renderError) {
    return (
      <div className="p-4 text-xs text-amber-700 dark:text-amber-300 bg-amber-50 dark:bg-amber-950/40 rounded-lg border border-amber-200 dark:border-amber-800">
        Visual PDF canvas fallback ({renderError}). Showing extracted page text on the right.
      </div>
    );
  }

  return (
    <div className="overflow-auto bg-slate-100 dark:bg-slate-950 rounded-lg border border-slate-200 dark:border-slate-800 p-3 flex justify-center max-h-[520px]">
      <canvas ref={canvasRef} className="max-w-full h-auto shadow-sm bg-white" />
    </div>
  );
}

export function DocumentsPage() {
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const queryClient = useQueryClient();
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const previewPanelRef = useRef<HTMLDivElement | null>(null);

  const [search, setSearch] = useState('');
  const [formatFilter, setFormatFilter] = useState('all');
  const [statusFilter, setStatusFilter] = useState('all');
  const [sortBy, setSortBy] = useState('date_desc');
  const [dragActive, setDragActive] = useState(false);

  const [uploadProgress, setUploadProgress] = useState<number | null>(null);
  const [uploadResults, setUploadResults] = useState<Array<{
    filename: string;
    ok: boolean;
    error?: string;
    pageCount?: number;
    chunkCount?: number;
    ocrUsed?: boolean;
  }> | null>(null);

  const [selectedDocId, setSelectedDocId] = useState<string | null>(searchParams.get('preview'));
  const [previewPageIndex, setPreviewPageIndex] = useState<number>(
    Math.max(1, Number(searchParams.get('page') || 1))
  );
  const [selectedSheetIndex, setSelectedSheetIndex] = useState(0);
  const [deleteTarget, setDeleteTarget] = useState<DocumentRow | null>(null);
  const [binaryBlob, setBinaryBlob] = useState<Blob | null>(null);
  const [imageObjectUrl, setImageObjectUrl] = useState<string | null>(null);

  useEffect(() => {
    const pId = searchParams.get('preview');
    const pPage = Number(searchParams.get('page') || 1);
    if (pId) {
      setSelectedDocId(pId);
      setPreviewPageIndex(Math.max(1, pPage));
    }
  }, [searchParams]);

  const docsQuery = useQuery({
    queryKey: ['documents', search, formatFilter, statusFilter, sortBy],
    queryFn: () =>
      apiFetch<{ documents: DocumentRow[]; availableFormats: string[] }>(
        `/api/documents?search=${encodeURIComponent(search)}&format=${encodeURIComponent(formatFilter)}&status=${encodeURIComponent(statusFilter)}&sort=${encodeURIComponent(sortBy)}`
      ),
    refetchInterval: (query) => {
      const docs = query.state.data?.documents;
      if (docs && docs.some((d) => isDocumentActive(d))) {
        return 1200;
      }
      return false;
    },
  });

  const activeDocIdsRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    const docs = docsQuery.data?.documents;
    if (!docs) return;
    const currentActive = new Set(docs.filter((d) => isDocumentActive(d)).map((d) => d.id));
    let anyFinished = false;
    for (const prevId of activeDocIdsRef.current) {
      if (!currentActive.has(prevId)) {
        anyFinished = true;
        break;
      }
    }
    activeDocIdsRef.current = currentActive;
    if (anyFinished) {
      void queryClient.invalidateQueries({ queryKey: ['dashboard-summary'] });
      void queryClient.invalidateQueries({ queryKey: ['knowledge-graph'] });
      if (selectedDocId) {
        void queryClient.invalidateQueries({ queryKey: ['document-preview', selectedDocId] });
      }
    }
  }, [docsQuery.data?.documents, queryClient, selectedDocId]);

  const previewQuery = useQuery({
    queryKey: ['document-preview', selectedDocId],
    queryFn: () => apiFetch<PreviewData>(`/api/documents/${selectedDocId}/preview-data`),
    enabled: Boolean(selectedDocId),
  });

  useEffect(() => {
    let active = true;
    let currentObjUrl: string | null = null;
    setBinaryBlob(null);
    setImageObjectUrl(null);
    setSelectedSheetIndex(0);

    const doc = previewQuery.data?.document;
    if (!doc) return;

    const needsBlob = ['pdf', 'png', 'jpeg', 'webp', 'tiff'].includes(doc.detected_format);
    if (!needsBlob) return;

    apiFetchBlob(`/api/documents/${doc.id}/file`)
      .then((blob) => {
        if (!active) return;
        setBinaryBlob(blob);
        if (['png', 'jpeg', 'webp', 'tiff'].includes(doc.detected_format)) {
          currentObjUrl = URL.createObjectURL(blob);
          setImageObjectUrl(currentObjUrl);
        }
      })
      .catch(() => {
        // ignore if binary preview failed
      });

    return () => {
      active = false;
      if (currentObjUrl) URL.revokeObjectURL(currentObjUrl);
    };
  }, [previewQuery.data?.document]);

  const deleteMutation = useMutation({
    mutationFn: (id: string) => apiFetch(`/api/documents/${id}`, { method: 'DELETE' }),
    onSuccess: (_data, deletedId) => {
      if (selectedDocId === deletedId) {
        setSelectedDocId(null);
        setSearchParams({});
      }
      setDeleteTarget(null);
      void queryClient.invalidateQueries({ queryKey: ['documents'] });
      void queryClient.invalidateQueries({ queryKey: ['dashboard-summary'] });
      void queryClient.invalidateQueries({ queryKey: ['knowledge-graph'] });
    },
  });

  const retryMutation = useMutation({
    mutationFn: (id: string) => apiFetch(`/api/documents/${id}/retry`, { method: 'POST' }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['documents'] });
    },
  });

  const handleUploadFiles = (fileList: FileList | File[]) => {
    const files = Array.from(fileList);
    if (files.length === 0) return;

    setUploadResults(null);
    setUploadProgress(0);

    const formData = new FormData();
    for (const f of files) {
      formData.append('files', f);
    }

    const xhr = new XMLHttpRequest();
    xhr.open('POST', '/api/documents/upload', true);
    xhr.withCredentials = true;
    xhr.setRequestHeader('X-Requested-With', 'DocuMind');
    const token = getAuthToken();
    if (token) {
      xhr.setRequestHeader('Authorization', `Bearer ${token}`);
    }

    xhr.upload.onprogress = (ev) => {
      if (ev.lengthComputable) {
        setUploadProgress(Math.min(95, Math.round((ev.loaded / ev.total) * 95)));
      }
    };

    xhr.onload = () => {
      setUploadProgress(100);
      try {
        const parsed = JSON.parse(xhr.responseText) as {
          results?: Array<{
            filename: string;
            ok: boolean;
            error?: string;
            status?: string;
            processingStage?: string;
            pageCount?: number;
            chunkCount?: number;
            ocrUsed?: boolean;
          }>;
          error?: string;
        };
        if (parsed.results) {
          setUploadResults(parsed.results);
        } else {
          setUploadResults([{ filename: files[0].name, ok: false, error: parsed.error || 'Upload failed' }]);
        }
      } catch {
        setUploadResults([{ filename: files[0].name, ok: false, error: 'Unexpected server response' }]);
      }
      setTimeout(() => setUploadProgress(null), 500);
      void queryClient.invalidateQueries({ queryKey: ['documents'] });
      void queryClient.invalidateQueries({ queryKey: ['dashboard-summary'] });
      void queryClient.invalidateQueries({ queryKey: ['knowledge-graph'] });
    };

    xhr.onerror = () => {
      setUploadProgress(null);
      setUploadResults([{ filename: files[0].name, ok: false, error: 'Network error during upload' }]);
    };

    xhr.send(formData);
  };

  const handlePreviewClick = (doc: DocumentRow) => {
    setSelectedDocId(doc.id);
    setPreviewPageIndex(1);
    setSearchParams({ preview: doc.id, page: '1' });
    setTimeout(() => {
      previewPanelRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }, 80);
  };

  const handleDownload = async (doc: DocumentRow) => {
    try {
      const blob = await apiFetchBlob(`/api/documents/${doc.id}/file?download=1`);
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = doc.original_filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch {
      // handled cleanly
    }
  };

  const handleChatAboutDoc = async (doc: DocumentRow) => {
    const res = await apiFetch<{ conversation: { id: string } }>('/api/chat/conversations', {
      method: 'POST',
      body: JSON.stringify({ scopedDocumentId: doc.id }),
    });
    navigate(`/chat?conversation=${res.conversation.id}`);
  };

  const previewDoc = previewQuery.data?.document;
  const previewSegments = previewQuery.data?.segments || [];
  const activeSegment =
    previewSegments.find((s) => s.location_index === previewPageIndex) || previewSegments[0];
  const sheets = previewQuery.data?.sheets || [];
  const activeSheet = sheets[selectedSheetIndex];

  return (
    <div className="max-w-7xl mx-auto space-y-6">
      {/* Upload Dropzone */}
      <div
        onDragOver={(e) => {
          e.preventDefault();
          setDragActive(true);
        }}
        onDragLeave={() => setDragActive(false)}
        onDrop={(e) => {
          e.preventDefault();
          setDragActive(false);
          if (e.dataTransfer.files?.length) handleUploadFiles(e.dataTransfer.files);
        }}
        className={`bg-white dark:bg-slate-900 border-2 border-dashed rounded-xl p-6 transition-colors ${
          dragActive
            ? 'border-violet-600 bg-violet-50/40 dark:bg-violet-950/30'
            : 'border-slate-300 dark:border-slate-700'
        }`}
      >
        <div className="flex flex-col sm:flex-row items-center justify-between gap-4">
          <div className="flex items-center gap-4">
            <div className="w-11 h-11 rounded-xl bg-violet-100 dark:bg-violet-950 flex items-center justify-center shrink-0">
              <Upload className="w-5 h-5 text-violet-600 dark:text-violet-400" />
            </div>
            <div>
              <h2 className="text-base font-semibold text-slate-900 dark:text-white">
                Upload Documents for Extraction &amp; Indexing
              </h2>
              <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                Drag and drop multiple files: PDF, DOCX, TXT, MD, RTF, ODT, HTML, XLSX, XLS, ODS, CSV, PPTX, ODP, PNG/JPG/WEBP/TIFF (OCR), JSON, XML, EPUB, code, and safe ZIP archives.
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <input
              ref={fileInputRef}
              type="file"
              multiple
              className="hidden"
              onChange={(e) => {
                if (e.target.files?.length) handleUploadFiles(e.target.files);
                e.target.value = '';
              }}
            />
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              className="px-4 py-2.5 bg-violet-600 hover:bg-violet-700 text-white text-sm font-medium rounded-lg transition-colors whitespace-nowrap"
            >
              Browse Files
            </button>
          </div>
        </div>

        {uploadProgress !== null && (
          <div className="mt-4">
            <div className="flex justify-between text-xs text-slate-600 dark:text-slate-300 mb-1 tabular-nums">
              <span>Uploading &amp; running extraction pipeline...</span>
              <span>{uploadProgress}%</span>
            </div>
            <div className="h-2 bg-slate-100 dark:bg-slate-800 rounded-full overflow-hidden">
              <div
                className="h-full bg-violet-600 transition-all duration-200"
                style={{ width: `${uploadProgress}%` }}
              />
            </div>
          </div>
        )}

        {uploadResults && (
          <div className="mt-4 space-y-2">
            {uploadResults.map((res, idx) => (
              <div
                key={`${res.filename}-${idx}`}
                className={`p-3 rounded-lg border text-xs flex items-start justify-between gap-3 ${
                  res.ok
                    ? 'bg-emerald-50 dark:bg-emerald-950/40 border-emerald-200 dark:border-emerald-800 text-emerald-800 dark:text-emerald-200'
                    : 'bg-red-50 dark:bg-red-950/40 border-red-200 dark:border-red-800 text-red-800 dark:text-red-200'
                }`}
              >
                <div className="flex items-start gap-2">
                  {res.ok ? (
                    <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" />
                  ) : (
                    <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                  )}
                  <div>
                    <span className="font-medium">{res.filename}</span>
                    {res.ok ? (
                      <span className="ml-2">
                        Uploaded — extraction &amp; OCR pipeline running in the table below.
                      </span>
                    ) : (
                      <span className="ml-2">{res.error}</span>
                    )}
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Filter & Search Toolbar */}
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4 flex flex-col md:flex-row items-stretch md:items-center gap-3">
        <div className="flex-1 relative">
          <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
          <input
            type="search"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Filter documents by filename..."
            className="w-full pl-9 pr-3 py-2 text-sm bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-700 rounded-lg focus:outline-none focus:ring-2 focus:ring-violet-600"
          />
        </div>

        <select
          value={formatFilter}
          onChange={(e) => setFormatFilter(e.target.value)}
          className="px-3 py-2 text-sm bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-700 rounded-lg"
          aria-label="Filter by file format"
        >
          <option value="all">All formats</option>
          {(docsQuery.data?.availableFormats || []).map((fmt) => (
            <option key={fmt} value={fmt}>
              {fmt.toUpperCase()}
            </option>
          ))}
        </select>

        <select
          value={statusFilter}
          onChange={(e) => setStatusFilter(e.target.value)}
          className="px-3 py-2 text-sm bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-700 rounded-lg"
          aria-label="Filter by processing status"
        >
          <option value="all">All statuses</option>
          <option value="completed">Completed</option>
          <option value="processing">Processing</option>
          <option value="failed">Failed</option>
        </select>

        <select
          value={sortBy}
          onChange={(e) => setSortBy(e.target.value)}
          className="px-3 py-2 text-sm bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-700 rounded-lg"
          aria-label="Sort documents"
        >
          <option value="date_desc">Newest first</option>
          <option value="date_asc">Oldest first</option>
          <option value="name_asc">Name (A–Z)</option>
          <option value="name_desc">Name (Z–A)</option>
          <option value="size_desc">Largest size</option>
          <option value="size_asc">Smallest size</option>
        </select>
      </div>

      {/* Document Table */}
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden">
        {docsQuery.isLoading ? (
          <div className="p-8 text-center text-sm text-slate-500 flex items-center justify-center gap-2">
            <Loader2 className="w-4 h-4 animate-spin" />
            <span>Loading your documents...</span>
          </div>
        ) : docsQuery.data?.documents.length ? (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/50 text-xs font-medium text-slate-500 dark:text-slate-400">
                  <th className="py-3 px-4">Document Name</th>
                  <th className="py-3 px-4">Type</th>
                  <th className="py-3 px-4 text-right">Size</th>
                  <th className="py-3 px-4">Upload Date</th>
                  <th className="py-3 px-4">Processing</th>
                  <th className="py-3 px-4">Extraction</th>
                  <th className="py-3 px-4 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800 text-sm">
                {docsQuery.data.documents.map((doc) => {
                  const isSelected = selectedDocId === doc.id;
                  return (
                    <tr
                      key={doc.id}
                      className={`hover:bg-slate-50 dark:hover:bg-slate-800/40 transition-colors ${
                        isSelected ? 'bg-violet-50/70 dark:bg-violet-950/30' : ''
                      }`}
                    >
                      <td className="py-3 px-4 font-medium text-slate-900 dark:text-white max-w-[260px]">
                        <div className="truncate" title={doc.original_filename}>
                          {doc.original_filename}
                        </div>
                        {doc.error_details && (
                          <p className="text-xs text-red-600 dark:text-red-400 truncate" title={doc.error_details}>
                            {doc.error_details}
                          </p>
                        )}
                      </td>
                      <td className="py-3 px-4 font-mono text-xs uppercase text-slate-600 dark:text-slate-300">
                        {doc.detected_format}
                      </td>
                      <td className="py-3 px-4 text-right font-mono text-xs text-slate-600 dark:text-slate-300 tabular-nums">
                        {formatBytes(doc.file_size)}
                      </td>
                      <td className="py-3 px-4 text-xs text-slate-500 dark:text-slate-400 tabular-nums whitespace-nowrap">
                        {formatDateTime(doc.uploaded_at)}
                      </td>
                      <td className="py-3 px-4 text-xs min-w-[165px]">
                        <div className="space-y-1">
                          <span
                            className={`inline-flex items-center gap-1.5 font-medium ${
                              doc.processing_stage === 'completed' || doc.processing_status === 'completed'
                                ? 'text-emerald-700 dark:text-emerald-400'
                                : doc.processing_stage === 'failed' || doc.processing_status === 'failed'
                                  ? 'text-red-600 dark:text-red-400'
                                  : 'text-violet-700 dark:text-violet-400'
                            }`}
                          >
                            {doc.processing_status === 'completed' ? (
                              <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                            ) : doc.processing_status === 'failed' ? (
                              <AlertCircle className="w-3.5 h-3.5 shrink-0" />
                            ) : (
                              <Loader2 className="w-3.5 h-3.5 shrink-0 animate-spin" />
                            )}
                            <span>{STAGE_LABELS[doc.processing_stage] || doc.processing_status}</span>
                          </span>
                          {(doc.processing_stage === 'ocr_processing' || (doc.ocr_used === 1 && isDocumentActive(doc))) && (
                            <div className="space-y-0.5">
                              <div className="h-1.5 w-32 bg-slate-200 dark:bg-slate-800 rounded-full overflow-hidden">
                                <div
                                  className="h-full bg-violet-600 transition-all duration-300"
                                  style={{ width: `${doc.ocr_progress || 0}%` }}
                                />
                              </div>
                              <p className="text-[11px] text-slate-500 tabular-nums">
                                OCR {doc.ocr_progress}%
                              </p>
                            </div>
                          )}
                        </div>
                      </td>
                      <td className="py-3 px-4 text-xs text-slate-600 dark:text-slate-300 tabular-nums">
                        <div>
                          {doc.pages_processed > 0 || doc.pages_failed > 0 ? (
                            <span>
                              {doc.pages_processed}/{doc.page_count} pages
                              {doc.pages_failed > 0 && (
                                <span className="text-amber-700 dark:text-amber-400 ml-1">
                                  ({doc.pages_failed} failed)
                                </span>
                              )}
                            </span>
                          ) : (
                            <span>{doc.extraction_status}</span>
                          )}
                        </div>
                        {(doc.ocr_used === 1 || doc.is_scanned_pdf === 1) && (
                          <div className="text-[11px] text-violet-700 dark:text-violet-300">
                            {doc.is_scanned_pdf === 1 ? 'Scanned PDF · OCR' : 'OCR'}
                          </div>
                        )}
                      </td>
                      <td className="py-3 px-4">
                        <div className="flex items-center justify-end gap-1.5">
                          {(doc.processing_status === 'failed' || doc.pages_failed > 0) && !isDocumentActive(doc) && (
                            <button
                              type="button"
                              onClick={() => retryMutation.mutate(doc.id)}
                              disabled={retryMutation.isPending}
                              className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-md text-xs font-medium bg-amber-50 dark:bg-amber-950/60 text-amber-800 dark:text-amber-300 hover:bg-amber-100 dark:hover:bg-amber-900 disabled:opacity-40"
                              title="Retry extraction & OCR processing"
                            >
                              <RotateCw className="w-3.5 h-3.5" />
                              <span>Retry</span>
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => handlePreviewClick(doc)}
                            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-md text-xs font-medium bg-violet-50 dark:bg-violet-950/60 text-violet-700 dark:text-violet-300 hover:bg-violet-100 dark:hover:bg-violet-900"
                            title="Preview below on this page"
                          >
                            <Eye className="w-3.5 h-3.5" />
                            <span>Preview</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => handleChatAboutDoc(doc)}
                            disabled={doc.indexing_status !== 'indexed'}
                            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-md text-xs font-medium border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-40"
                            title="Chat about this document"
                          >
                            <MessageSquareText className="w-3.5 h-3.5" />
                            <span>Chat</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => handleDownload(doc)}
                            className="p-1.5 rounded-md text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800"
                            title="Download original file"
                          >
                            <Download className="w-3.5 h-3.5" />
                          </button>
                          <button
                            type="button"
                            onClick={() => setDeleteTarget(doc)}
                            className="p-1.5 rounded-md text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/50"
                            title="Delete document"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        ) : (
          <div className="p-12 text-center">
            <FileText className="w-10 h-10 text-slate-300 dark:text-slate-700 mx-auto" />
            <h3 className="mt-3 text-sm font-semibold text-slate-900 dark:text-white">No documents found</h3>
            <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
              Upload a document above to extract text, generate embeddings, and build your knowledge graph.
            </p>
          </div>
        )}
      </div>

      {/* Inline Same-Page Document Preview Panel (Critical Requirement) */}
      {selectedDocId && (
        <div
          ref={previewPanelRef}
          className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-6 space-y-5"
        >
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pb-4 border-b border-slate-200 dark:border-slate-800">
            <div>
              <div className="flex items-center gap-2">
                <FileText className="w-4 h-4 text-violet-600 dark:text-violet-400" />
                <h3 className="text-base font-semibold text-slate-900 dark:text-white">
                  {previewDoc?.original_filename || 'Loading preview...'}
                </h3>
              </div>
              {previewDoc && (
                <p className="mt-1 text-xs text-slate-500 dark:text-slate-400 tabular-nums">
                  {previewDoc.detected_format.toUpperCase()} · {formatBytes(previewDoc.file_size)} · {previewDoc.page_count} segment(s) · {previewQuery.data?.chunkCount ?? 0} indexed chunks · Uploaded {formatDateTime(previewDoc.uploaded_at)}
                </p>
              )}
            </div>

            <div className="flex items-center gap-2">
              {previewDoc && (
                <button
                  type="button"
                  onClick={() => handleDownload(previewDoc)}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium border border-slate-200 dark:border-slate-700 rounded-lg hover:bg-slate-50 dark:hover:bg-slate-800"
                >
                  <Download className="w-3.5 h-3.5" />
                  <span>Download</span>
                </button>
              )}
              <button
                type="button"
                onClick={() => {
                  setSelectedDocId(null);
                  setSearchParams({});
                }}
                className="p-1.5 rounded-lg text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800"
                aria-label="Close preview"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
          </div>

          {previewQuery.isLoading ? (
            <div className="py-10 text-center text-sm text-slate-500">Loading document preview...</div>
          ) : previewDoc && isDocumentActive(previewDoc) ? (
            <div className="p-4 rounded-lg bg-violet-50 dark:bg-violet-950/40 border border-violet-200 dark:border-violet-800 text-sm text-violet-800 dark:text-violet-200 flex items-center gap-2">
              <Loader2 className="w-4 h-4 animate-spin shrink-0" />
              <span>
                Document is currently in stage: {STAGE_LABELS[previewDoc.processing_stage] || previewDoc.processing_stage}
                {previewDoc.processing_stage === 'ocr_processing' ? ` (${previewDoc.ocr_progress}% · ${previewDoc.pages_processed}/${previewDoc.page_count} pages)` : ''}
              </span>
            </div>
          ) : previewDoc?.processing_status === 'failed' ? (
            <div className="p-4 rounded-lg bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-800 text-sm text-red-700 dark:text-red-300 flex flex-wrap items-center justify-between gap-3">
              <span>Extraction failed: {previewDoc.error_details || 'Unknown processing error'}</span>
              <button
                type="button"
                onClick={() => retryMutation.mutate(previewDoc.id)}
                disabled={retryMutation.isPending}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-medium bg-red-600 hover:bg-red-700 text-white"
              >
                <RotateCw className="w-3.5 h-3.5" />
                <span>Retry Processing</span>
              </button>
            </div>
          ) : sheets.length > 0 ? (
            /* Spreadsheet Preview with Sheet Tabs */
            <div className="space-y-4">
              <div className="flex items-center gap-1.5 overflow-x-auto pb-1">
                {sheets.map((s, idx) => (
                  <button
                    key={s.name}
                    type="button"
                    onClick={() => setSelectedSheetIndex(idx)}
                    className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium whitespace-nowrap transition-colors ${
                      idx === selectedSheetIndex
                        ? 'bg-violet-600 text-white'
                        : 'bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-700'
                    }`}
                  >
                    <FileSpreadsheet className="w-3.5 h-3.5" />
                    <span>{s.name}</span>
                  </button>
                ))}
              </div>
              {activeSheet && (
                <div className="overflow-auto max-h-[460px] border border-slate-200 dark:border-slate-800 rounded-lg">
                  <table className="w-full text-xs text-left border-collapse">
                    <tbody>
                      {activeSheet.rows.map((row, rIdx) => (
                        <tr
                          key={rIdx}
                          className={
                            rIdx === 0
                              ? 'bg-slate-100 dark:bg-slate-800 font-semibold sticky top-0'
                              : 'border-t border-slate-100 dark:border-slate-800'
                          }
                        >
                          <td className="px-2.5 py-1.5 font-mono text-slate-400 border-r border-slate-200 dark:border-slate-800 tabular-nums">
                            {rIdx + 1}
                          </td>
                          {row.map((cell, cIdx) => (
                            <td key={cIdx} className="px-3 py-1.5 border-r border-slate-100 dark:border-slate-800 whitespace-nowrap">
                              {cell}
                            </td>
                          ))}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          ) : (
            /* Page / Slide / Image / Text Preview with Navigation */
            <div className="space-y-4">
              {previewSegments.length > 0 && (
                <div className="flex flex-wrap items-center justify-between gap-3 bg-slate-50 dark:bg-slate-950 p-3 rounded-lg border border-slate-200 dark:border-slate-800">
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      disabled={previewPageIndex <= 1}
                      onClick={() => setPreviewPageIndex((p) => Math.max(1, p - 1))}
                      className="p-1.5 rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 disabled:opacity-40"
                      aria-label="Previous page"
                    >
                      <ChevronLeft className="w-4 h-4" />
                    </button>
                    <span className="text-xs font-medium tabular-nums">
                      {activeSegment?.source_location || `Page ${previewPageIndex}`} ({previewPageIndex} of {previewSegments.length})
                    </span>
                    <button
                      type="button"
                      disabled={previewPageIndex >= previewSegments.length}
                      onClick={() => setPreviewPageIndex((p) => Math.min(previewSegments.length, p + 1))}
                      className="p-1.5 rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 disabled:opacity-40"
                      aria-label="Next page"
                    >
                      <ChevronRight className="w-4 h-4" />
                    </button>
                  </div>

                  {previewSegments.length > 1 && (
                    <div className="flex items-center gap-2">
                      <label className="text-xs text-slate-500">Jump to:</label>
                      <select
                        value={previewPageIndex}
                        onChange={(e) => setPreviewPageIndex(Number(e.target.value))}
                        className="px-2.5 py-1 text-xs bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-md"
                      >
                        {previewSegments.map((seg) => (
                          <option key={seg.id} value={seg.location_index}>
                            {seg.source_location}
                          </option>
                        ))}
                      </select>
                    </div>
                  )}
                </div>
              )}

              <div className={`grid gap-4 ${binaryBlob && (previewDoc?.detected_format === 'pdf' || imageObjectUrl) ? 'grid-cols-1 lg:grid-cols-2' : 'grid-cols-1'}`}>
                {previewDoc?.detected_format === 'pdf' && binaryBlob && (
                  <PdfCanvasPage fileBlob={binaryBlob} pageNumber={previewPageIndex} />
                )}

                {imageObjectUrl && (
                  <div className="bg-slate-100 dark:bg-slate-950 rounded-lg border border-slate-200 dark:border-slate-800 p-3 flex items-center justify-center max-h-[520px] overflow-auto">
                    <img
                      src={imageObjectUrl}
                      alt={previewDoc?.original_filename || 'Uploaded image preview'}
                      className="max-w-full max-h-[480px] object-contain rounded"
                    />
                  </div>
                )}

                <div className="bg-slate-50 dark:bg-slate-950 rounded-lg border border-slate-200 dark:border-slate-800 p-4 max-h-[520px] overflow-auto">
                  <div className="flex items-center justify-between mb-2">
                    <span className="text-xs font-semibold text-slate-600 dark:text-slate-300">
                      Extracted Content · {activeSegment?.source_location || 'Segment'}
                    </span>
                    <span className="text-[11px] text-slate-400 font-mono tabular-nums">
                      {activeSegment?.char_count ?? 0} chars
                    </span>
                  </div>
                  <pre className="whitespace-pre-wrap text-xs leading-relaxed text-slate-800 dark:text-slate-200 font-sans">
                    {activeSegment?.normalized_text || 'No extracted text for this segment.'}
                  </pre>
                </div>
              </div>
            </div>
          )}
        </div>
      )}

      {/* Delete Confirmation Modal */}
      {deleteTarget && (
        <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4">
          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl max-w-md w-full p-6 space-y-4">
            <h3 className="text-base font-semibold text-slate-900 dark:text-white">
              Confirm Document Deletion
            </h3>
            <p className="text-sm text-slate-600 dark:text-slate-300">
              Permanently delete <span className="font-medium">&ldquo;{deleteTarget.original_filename}&rdquo;</span>, its extracted chunks, embeddings, and knowledge graph links? This action cannot be undone.
            </p>
            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setDeleteTarget(null)}
                className="px-4 py-2 text-sm font-medium border border-slate-200 dark:border-slate-700 rounded-lg hover:bg-slate-50 dark:hover:bg-slate-800"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={deleteMutation.isPending}
                onClick={() => deleteMutation.mutate(deleteTarget.id)}
                className="px-4 py-2 text-sm font-medium bg-red-600 hover:bg-red-700 text-white rounded-lg disabled:opacity-50"
              >
                {deleteMutation.isPending ? 'Deleting...' : 'Delete Permanently'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
