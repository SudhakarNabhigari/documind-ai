import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import JSZip from 'jszip';
import mammoth from 'mammoth';
import * as XLSX from 'xlsx';
import { XMLParser } from 'fast-xml-parser';
import Tesseract from 'tesseract.js';
import db, { UPLOADS_DIR } from '../db/database.ts';
import { buildOllamaAuthHeaders } from './ollamaGateway.ts';
import { recordAuditLog, resolveConfinedPath, validateOllamaUrl } from './security.ts';
import { validateUploadedFile } from './fileValidator.ts';
import { rebuildUserKnowledgeGraph } from './knowledgeGraphBuilder.ts';

const execFileAsync = promisify(execFile);

export type ProcessingStage =
  | 'uploaded'
  | 'processing'
  | 'extracting'
  | 'ocr_processing'
  | 'chunking'
  | 'embedding'
  | 'indexing'
  | 'completed'
  | 'failed';

export interface FailedPageDetail {
  page: number;
  reason: string;
}

export interface ExtractedSegment {
  sourceLocation: string;
  locationType: 'page' | 'sheet' | 'slide' | 'chapter' | 'archive_entry' | 'ocr' | 'section';
  locationIndex: number;
  rawText: string;
}

export interface ProcessDocumentOutcome {
  documentId: string;
  status: 'uploaded' | 'completed' | 'failed';
  processingStage: ProcessingStage;
  pageCount: number;
  pagesProcessed: number;
  pagesFailed: number;
  failedPages: FailedPageDetail[];
  chunkCount: number;
  ocrUsed: boolean;
  isScannedPdf: boolean;
  errorDetails?: string;
}

const WORKSPACE_DIR = path.resolve(process.cwd(), 'workspace');
const TMP_OCR_DIR = path.join(WORKSPACE_DIR, 'tmp');
const TESSDATA_CACHE_DIR = path.join(WORKSPACE_DIR, 'tessdata');

const MAX_ARCHIVE_ENTRIES = 25;
const MAX_ARCHIVE_TOTAL_BYTES = 50 * 1024 * 1024;
const MAX_COMPRESSION_RATIO = 50;

const MAX_PDF_TOTAL_PAGES = 200;
const MAX_PDF_OCR_PAGES = 30;
const PDF_OCR_RENDER_DPI = 150;
const GS_RENDER_TIMEOUT_MS = 25_000;
const OCR_PAGE_TIMEOUT_MS = 35_000;
const MIN_SELECTABLE_ALNUM_CHARS = 20;

const activeProcessingJobs = new Set<string>();

export function isDocumentProcessingActive(documentId: string): boolean {
  return activeProcessingJobs.has(documentId);
}

function normalizeText(text: string): string {
  return text
    .replace(/\r\n/g, '\n')
    .replace(/\u0000/g, '')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4));
}

export function buildTermFrequencyVector(text: string): Record<string, number> {
  const tokens = text
    .toLowerCase()
    .replace(/[^a-z0-9\s_-]/g, ' ')
    .split(/\s+/)
    .filter((t) => t.length >= 2);
  const counts: Record<string, number> = {};
  for (const t of tokens) {
    counts[t] = (counts[t] || 0) + 1;
  }
  return counts;
}

function chunkSegments(
  segments: ExtractedSegment[],
  chunkSize: number,
  chunkOverlap: number
): Array<{ sourceLocation: string; locationIndex: number; content: string }> {
  const chunks: Array<{ sourceLocation: string; locationIndex: number; content: string }> = [];
  const safeSize = Math.max(250, Math.min(2500, chunkSize));
  const safeOverlap = Math.max(0, Math.min(Math.floor(safeSize / 2), chunkOverlap));

  for (const seg of segments) {
    const clean = normalizeText(seg.rawText);
    if (!clean) continue;

    if (clean.length <= safeSize) {
      chunks.push({
        sourceLocation: seg.sourceLocation,
        locationIndex: seg.locationIndex,
        content: clean,
      });
      continue;
    }

    let start = 0;
    while (start < clean.length) {
      let end = Math.min(clean.length, start + safeSize);
      if (end < clean.length) {
        const lastSpace = clean.lastIndexOf(' ', end);
        if (lastSpace > start + safeSize * 0.5) {
          end = lastSpace;
        }
      }
      const slice = clean.slice(start, end).trim();
      if (slice.length > 0) {
        chunks.push({
          sourceLocation: seg.sourceLocation,
          locationIndex: seg.locationIndex,
          content: slice,
        });
      }
      if (end >= clean.length) break;
      start = Math.max(start + 1, end - safeOverlap);
    }
  }

  return chunks;
}

function stripHtmlTags(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<\/(p|div|h1|h2|h3|h4|h5|h6|li|tr|br)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"');
}

function stripRtf(rtf: string): string {
  return rtf
    .replace(/\{\\\*?[^{}]*\}/g, ' ')
    .replace(/\\par[d]?/g, '\n')
    .replace(/\\tab/g, '\t')
    .replace(/\\'[0-9a-fA-F]{2}/g, ' ')
    .replace(/\\[a-zA-Z]+-?\d* ?/g, '')
    .replace(/[{}]/g, '');
}

function collectXmlStrings(node: unknown, out: string[]): void {
  if (typeof node === 'string') {
    const t = node.trim();
    if (t) out.push(t);
    return;
  }
  if (Array.isArray(node)) {
    for (const item of node) collectXmlStrings(item, out);
    return;
  }
  if (node && typeof node === 'object') {
    for (const [key, val] of Object.entries(node)) {
      if (key.startsWith('@_')) continue;
      collectXmlStrings(val, out);
    }
  }
}

async function isGhostscriptAvailable(): Promise<boolean> {
  try {
    await execFileAsync('gs', ['--version'], { timeout: 5000 });
    return true;
  } catch {
    return false;
  }
}

function updateDocumentProgress(
  documentId: string,
  fields: Partial<{
    pageCount: number;
    processingStatus: 'pending' | 'processing' | 'completed' | 'failed';
    processingStage: ProcessingStage;
    extractionStatus: 'pending' | 'processing' | 'partial' | 'completed' | 'failed';
    indexingStatus: 'pending' | 'indexing' | 'indexed' | 'failed';
    ocrUsed: boolean;
    isScannedPdf: boolean;
    ocrProgress: number;
    pagesProcessed: number;
    pagesFailed: number;
    failedPages: FailedPageDetail[];
    errorDetails: string | null;
  }>
): void {
  const sets: string[] = [];
  const vals: Array<string | number | null> = [];

  if (fields.pageCount !== undefined) {
    sets.push('page_count = ?');
    vals.push(fields.pageCount);
  }
  if (fields.processingStatus !== undefined) {
    sets.push('processing_status = ?');
    vals.push(fields.processingStatus);
  }
  if (fields.processingStage !== undefined) {
    sets.push('processing_stage = ?');
    vals.push(fields.processingStage);
  }
  if (fields.extractionStatus !== undefined) {
    sets.push('extraction_status = ?');
    vals.push(fields.extractionStatus);
  }
  if (fields.indexingStatus !== undefined) {
    sets.push('indexing_status = ?');
    vals.push(fields.indexingStatus);
  }
  if (fields.ocrUsed !== undefined) {
    sets.push('ocr_used = ?');
    vals.push(fields.ocrUsed ? 1 : 0);
  }
  if (fields.isScannedPdf !== undefined) {
    sets.push('is_scanned_pdf = ?');
    vals.push(fields.isScannedPdf ? 1 : 0);
  }
  if (fields.ocrProgress !== undefined) {
    sets.push('ocr_progress = ?');
    vals.push(Math.max(0, Math.min(100, Math.round(fields.ocrProgress))));
  }
  if (fields.pagesProcessed !== undefined) {
    sets.push('pages_processed = ?');
    vals.push(fields.pagesProcessed);
  }
  if (fields.pagesFailed !== undefined) {
    sets.push('pages_failed = ?');
    vals.push(fields.pagesFailed);
  }
  if (fields.failedPages !== undefined) {
    sets.push('failed_pages_json = ?');
    vals.push(JSON.stringify(fields.failedPages));
  }
  if (fields.errorDetails !== undefined) {
    sets.push('error_details = ?');
    vals.push(fields.errorDetails);
  }

  if (sets.length === 0) return;
  vals.push(documentId);
  db.prepare(`UPDATE documents SET ${sets.join(', ')} WHERE id = ?`).run(...vals);
}

interface PdfExtractionResult {
  segments: ExtractedSegment[];
  ocrUsed: boolean;
  isScannedPdf: boolean;
  totalPages: number;
  pagesProcessed: number;
  pagesFailed: number;
  failedPages: FailedPageDetail[];
}

async function createConfiguredTesseractWorker(): Promise<Tesseract.Worker> {
  await fs.mkdir(TESSDATA_CACHE_DIR, { recursive: true });
  const worker = await Tesseract.createWorker('eng', 1, {
    cachePath: TESSDATA_CACHE_DIR,
  });
  await worker.setParameters({
    user_defined_dpi: String(PDF_OCR_RENDER_DPI),
  });
  return worker;
}

async function recognizeWithTimeout(
  worker: Tesseract.Worker,
  imgBuf: Buffer,
  timeoutMs = OCR_PAGE_TIMEOUT_MS
): Promise<string> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    const res = await Promise.race([
      worker.recognize(imgBuf),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`OCR timed out after ${Math.round(timeoutMs / 1000)}s`)), timeoutMs);
      }),
    ]);
    return normalizeText(res.data?.text || '');
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function renderPdfPageToPng(pdfPath: string, pageNum: number, outPngPath: string): Promise<Buffer> {
  await execFileAsync(
    'gs',
    [
      '-dNOPAUSE',
      '-dBATCH',
      '-dSAFER',
      '-dQUIET',
      '-sDEVICE=png16m',
      `-r${PDF_OCR_RENDER_DPI}`,
      `-dFirstPage=${pageNum}`,
      `-dLastPage=${pageNum}`,
      `-sOutputFile=${outPngPath}`,
      pdfPath,
    ],
    { timeout: GS_RENDER_TIMEOUT_MS }
  );

  const imgBuf = await fs.readFile(outPngPath);
  if (imgBuf.length === 0) {
    throw new Error('Rendered page image was empty');
  }
  return imgBuf;
}

async function extractPdfWithOcrFallback(params: {
  buf: Buffer;
  ocrEnabled: boolean;
  confinedPdfPath?: string;
  documentId?: string;
  reportProgress?: boolean;
}): Promise<PdfExtractionResult> {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  let loadingTask: ReturnType<typeof pdfjs.getDocument> | null = null;
  let pdf: Awaited<ReturnType<typeof pdfjs.getDocument>['promise']> | null = null;

  try {
    loadingTask = pdfjs.getDocument({
      data: new Uint8Array(params.buf),
      useSystemFonts: true,
      disableFontFace: true,
      verbosity: 0,
    });
    pdf = await loadingTask.promise;
  } catch (err) {
    const errObj = err as { name?: string; message?: string };
    const msg = errObj?.message || 'Unable to parse PDF';
    if (errObj?.name === 'PasswordException' || /password/i.test(msg)) {
      throw new Error('PDF is password-protected or encrypted. Remove the password lock and retry.');
    }
    throw new Error(`Corrupt or unreadable PDF document (${msg}).`);
  }

  const totalPages = pdf.numPages;
  if (totalPages === 0) {
    await loadingTask.destroy().catch(() => {});
    throw new Error('PDF contains 0 readable pages.');
  }

  if (totalPages > MAX_PDF_TOTAL_PAGES) {
    await loadingTask.destroy().catch(() => {});
    throw new Error(`PDF has ${totalPages} pages, exceeding the safe processing limit of ${MAX_PDF_TOTAL_PAGES} pages.`);
  }

  const segmentsByPage = new Map<number, ExtractedSegment>();
  const pagesNeedingOcr: number[] = [];
  let pagesProcessed = 0;
  const failedPages: FailedPageDetail[] = [];

  try {
    for (let pageNum = 1; pageNum <= totalPages; pageNum++) {
      try {
        const page = await pdf.getPage(pageNum);
        const content = await page.getTextContent();
        const lines: string[] = [];
        for (const item of content.items) {
          if ('str' in item && typeof item.str === 'string') {
            lines.push(item.str);
            if ('hasEOL' in item && item.hasEOL) {
              lines.push('\n');
            } else {
              lines.push(' ');
            }
          }
        }
        const pageText = normalizeText(lines.join(''));
        const alnumLength = pageText.replace(/[^a-zA-Z0-9]/g, '').length;

        if (alnumLength >= MIN_SELECTABLE_ALNUM_CHARS) {
          segmentsByPage.set(pageNum, {
            sourceLocation: `Page ${pageNum}`,
            locationType: 'page',
            locationIndex: pageNum,
            rawText: pageText,
          });
          pagesProcessed++;
        } else {
          pagesNeedingOcr.push(pageNum);
        }
      } catch (pageErr) {
        const reason = pageErr instanceof Error ? pageErr.message : 'Page inspection failed';
        pagesNeedingOcr.push(pageNum);
        if (reason && /corrupt|invalid/i.test(reason)) {
          failedPages.push({ page: pageNum, reason });
        }
      }
    }
  } finally {
    await loadingTask?.destroy().catch(() => {});
  }

  // Case 1: Normal selectable-text PDF (no pages need OCR)
  if (pagesNeedingOcr.length === 0) {
    const ordered = Array.from(segmentsByPage.values()).sort((a, b) => a.locationIndex - b.locationIndex);
    return {
      segments: ordered,
      ocrUsed: false,
      isScannedPdf: false,
      totalPages,
      pagesProcessed,
      pagesFailed: 0,
      failedPages: [],
    };
  }

  const isScannedPdf = pagesNeedingOcr.length === totalPages;

  // Case 2: Scanned / mixed PDF when OCR is disabled
  if (!params.ocrEnabled) {
    if (isScannedPdf) {
      throw new Error(
        'PDF contains no selectable text layer (scanned image PDF) and automatic OCR is disabled. Enable OCR in Settings → Document Processing and click Retry.'
      );
    }
    for (const p of pagesNeedingOcr) {
      failedPages.push({ page: p, reason: 'Scanned page skipped because OCR is disabled in Settings.' });
    }
    const ordered = Array.from(segmentsByPage.values()).sort((a, b) => a.locationIndex - b.locationIndex);
    return {
      segments: ordered,
      ocrUsed: false,
      isScannedPdf: false,
      totalPages,
      pagesProcessed,
      pagesFailed: failedPages.length,
      failedPages,
    };
  }

  // Case 3: Verify Ghostscript rasterizer availability
  const gsOk = await isGhostscriptAvailable();
  if (!gsOk) {
    const configErr =
      'Automatic PDF OCR requires Ghostscript ("gs") to render scanned pages to PNG for Tesseract OCR, but Ghostscript is not available on this server. Install Ghostscript (e.g. apt install ghostscript) and click Retry.';
    if (isScannedPdf) {
      throw new Error(configErr);
    }
    for (const p of pagesNeedingOcr) {
      failedPages.push({ page: p, reason: configErr });
    }
    const ordered = Array.from(segmentsByPage.values()).sort((a, b) => a.locationIndex - b.locationIndex);
    return {
      segments: ordered,
      ocrUsed: false,
      isScannedPdf: false,
      totalPages,
      pagesProcessed,
      pagesFailed: failedPages.length,
      failedPages,
    };
  }

  // Case 4: Perform per-page Ghostscript rasterization + Tesseract OCR
  if (params.reportProgress && params.documentId) {
    updateDocumentProgress(params.documentId, {
      pageCount: totalPages,
      processingStage: 'ocr_processing',
      extractionStatus: 'processing',
      ocrUsed: true,
      isScannedPdf,
      ocrProgress: 0,
      pagesProcessed,
      pagesFailed: failedPages.length,
      failedPages,
    });
  }

  const ocrBatchPages = pagesNeedingOcr.slice(0, MAX_PDF_OCR_PAGES);
  const cappedPages = pagesNeedingOcr.slice(MAX_PDF_OCR_PAGES);
  for (const skippedPage of cappedPages) {
    failedPages.push({
      page: skippedPage,
      reason: `Skipped: exceeds per-PDF OCR limit (${MAX_PDF_OCR_PAGES} scanned pages max per file).`,
    });
  }

  const jobDirName = `ocr_${params.documentId || crypto.randomUUID()}_${Date.now()}`;
  await fs.mkdir(TMP_OCR_DIR, { recursive: true });
  const tempJobDir = resolveConfinedPath(TMP_OCR_DIR, jobDirName);
  await fs.mkdir(tempJobDir, { recursive: true });

  let pdfPathForGs = params.confinedPdfPath;
  if (!pdfPathForGs) {
    pdfPathForGs = resolveConfinedPath(tempJobDir, 'input.pdf');
    await fs.writeFile(pdfPathForGs, params.buf);
  }

  let worker: Tesseract.Worker | null = null;
  let pagesFailed = failedPages.length;

  try {
    worker = await createConfiguredTesseractWorker();

    for (let idx = 0; idx < ocrBatchPages.length; idx++) {
      const pageNum = ocrBatchPages[idx];
      const outPngPath = resolveConfinedPath(tempJobDir, `page_${pageNum}.png`);
      try {
        const pngBuf = await renderPdfPageToPng(pdfPathForGs, pageNum, outPngPath);
        const ocrText = await recognizeWithTimeout(worker, pngBuf, OCR_PAGE_TIMEOUT_MS);

        if (!ocrText || ocrText.replace(/[^a-zA-Z0-9]/g, '').length < 3) {
          pagesFailed++;
          failedPages.push({
            page: pageNum,
            reason: 'OCR completed for this page but detected no readable text.',
          });
        } else {
          segmentsByPage.set(pageNum, {
            sourceLocation: `Page ${pageNum}`,
            locationType: 'page',
            locationIndex: pageNum,
            rawText: ocrText,
          });
          pagesProcessed++;
        }
      } catch (pageOcrErr) {
        pagesFailed++;
        failedPages.push({
          page: pageNum,
          reason: pageOcrErr instanceof Error ? pageOcrErr.message : 'Page rendering or OCR failed',
        });
      } finally {
        await fs.unlink(outPngPath).catch(() => {});
      }

      if (params.reportProgress && params.documentId) {
        const pct = Math.round(((idx + 1) / ocrBatchPages.length) * 100);
        updateDocumentProgress(params.documentId, {
          ocrProgress: pct,
          pagesProcessed,
          pagesFailed,
          failedPages,
        });
      }
    }
  } finally {
    if (worker) {
      await worker.terminate().catch(() => {});
    }
    await fs.rm(tempJobDir, { recursive: true, force: true }).catch(() => {});
  }

  const orderedSegments = Array.from(segmentsByPage.values()).sort(
    (a, b) => a.locationIndex - b.locationIndex
  );

  if (orderedSegments.length === 0) {
    const firstErr = failedPages[0]?.reason || 'No readable text could be extracted by OCR.';
    throw new Error(`OCR failed across all ${totalPages} page(s): ${firstErr}`);
  }

  return {
    segments: orderedSegments,
    ocrUsed: true,
    isScannedPdf,
    totalPages,
    pagesProcessed,
    pagesFailed,
    failedPages,
  };
}

async function extractImageOcrSegments(buf: Buffer): Promise<ExtractedSegment[]> {
  let worker: Tesseract.Worker | null = null;
  try {
    worker = await createConfiguredTesseractWorker();
    const text = await recognizeWithTimeout(worker, buf, OCR_PAGE_TIMEOUT_MS);
    return [
      {
        sourceLocation: 'Image OCR',
        locationType: 'ocr',
        locationIndex: 1,
        rawText: text,
      },
    ];
  } finally {
    if (worker) {
      await worker.terminate().catch(() => {});
    }
  }
}

interface FormatExtractionSummary {
  segments: ExtractedSegment[];
  ocrUsed: boolean;
  isScannedPdf: boolean;
  totalPages: number;
  pagesProcessed: number;
  pagesFailed: number;
  failedPages: FailedPageDetail[];
}

async function extractSegmentsByFormat(
  format: string,
  buf: Buffer,
  ocrEnabled: boolean,
  options?: {
    depth?: number;
    confinedPath?: string;
    documentId?: string;
    reportProgress?: boolean;
  }
): Promise<FormatExtractionSummary> {
  const depth = options?.depth ?? 0;

  if (format === 'pdf') {
    return await extractPdfWithOcrFallback({
      buf,
      ocrEnabled,
      confinedPdfPath: options?.confinedPath,
      documentId: options?.documentId,
      reportProgress: options?.reportProgress,
    });
  }

  if (format === 'docx') {
    const res = await mammoth.extractRawText({ buffer: buf });
    const text = normalizeText(res.value || '');
    if (!text) throw new Error('DOCX document produced empty extracted text.');
    const paragraphs = text.split(/\n\n+/);
    const segments: ExtractedSegment[] = [];
    const perPage = 12;
    for (let i = 0; i < paragraphs.length; i += perPage) {
      const idx = Math.floor(i / perPage) + 1;
      segments.push({
        sourceLocation: `Section ${idx}`,
        locationType: 'section',
        locationIndex: idx,
        rawText: paragraphs.slice(i, i + perPage).join('\n\n'),
      });
    }
    return {
      segments,
      ocrUsed: false,
      isScannedPdf: false,
      totalPages: segments.length,
      pagesProcessed: segments.length,
      pagesFailed: 0,
      failedPages: [],
    };
  }

  if (format === 'xlsx' || format === 'xls' || format === 'ods' || format === 'csv') {
    const workbook = XLSX.read(buf, { type: 'buffer' });
    const segments: ExtractedSegment[] = [];
    workbook.SheetNames.forEach((sheetName, idx) => {
      const sheet = workbook.Sheets[sheetName];
      if (!sheet) return;
      const rows = XLSX.utils.sheet_to_json<unknown[]>(sheet, { header: 1, defval: '' });
      const lines = rows
        .map((row, rowIdx) => {
          const cells = (Array.isArray(row) ? row : []).map((c) => String(c ?? '').trim());
          if (cells.every((c) => !c)) return '';
          return `Row ${rowIdx + 1}: ${cells.join(' | ')}`;
        })
        .filter(Boolean);
      if (lines.length > 0) {
        segments.push({
          sourceLocation: `Sheet: ${sheetName}`,
          locationType: 'sheet',
          locationIndex: idx + 1,
          rawText: lines.join('\n'),
        });
      }
    });
    if (segments.length === 0) {
      throw new Error('Spreadsheet contains no readable rows or cells.');
    }
    return {
      segments,
      ocrUsed: false,
      isScannedPdf: false,
      totalPages: segments.length,
      pagesProcessed: segments.length,
      pagesFailed: 0,
      failedPages: [],
    };
  }

  if (format === 'pptx') {
    const zip = await JSZip.loadAsync(buf);
    const parser = new XMLParser({ ignoreAttributes: true });
    const slideFiles = Object.keys(zip.files)
      .filter((name) => /^ppt\/slides\/slide\d+\.xml$/i.test(name))
      .sort((a, b) => {
        const na = Number(a.match(/slide(\d+)\.xml/i)?.[1] || 0);
        const nb = Number(b.match(/slide(\d+)\.xml/i)?.[1] || 0);
        return na - nb;
      });
    const segments: ExtractedSegment[] = [];
    for (let i = 0; i < slideFiles.length; i++) {
      const xml = await zip.files[slideFiles[i]].async('string');
      const parsed = parser.parse(xml);
      const strings: string[] = [];
      collectXmlStrings(parsed, strings);
      const text = normalizeText(strings.join('\n'));
      if (text) {
        segments.push({
          sourceLocation: `Slide ${i + 1}`,
          locationType: 'slide',
          locationIndex: i + 1,
          rawText: text,
        });
      }
    }
    if (segments.length === 0) throw new Error('PPTX presentation contains no extractable slide text.');
    return {
      segments,
      ocrUsed: false,
      isScannedPdf: false,
      totalPages: segments.length,
      pagesProcessed: segments.length,
      pagesFailed: 0,
      failedPages: [],
    };
  }

  if (format === 'odt' || format === 'odp') {
    const zip = await JSZip.loadAsync(buf);
    const contentEntry = zip.files['content.xml'];
    if (!contentEntry) throw new Error(`Invalid ${format.toUpperCase()} archive: missing content.xml`);
    const xml = await contentEntry.async('string');
    const parser = new XMLParser({ ignoreAttributes: true });
    const parsed = parser.parse(xml);
    const strings: string[] = [];
    collectXmlStrings(parsed, strings);
    const text = normalizeText(strings.join('\n'));
    if (!text) throw new Error(`${format.toUpperCase()} document contains no extractable text.`);
    return {
      segments: [
        {
          sourceLocation: format === 'odp' ? 'Slide 1' : 'Section 1',
          locationType: format === 'odp' ? 'slide' : 'section',
          locationIndex: 1,
          rawText: text,
        },
      ],
      ocrUsed: false,
      isScannedPdf: false,
      totalPages: 1,
      pagesProcessed: 1,
      pagesFailed: 0,
      failedPages: [],
    };
  }

  if (format === 'epub') {
    const zip = await JSZip.loadAsync(buf);
    const chapterFiles = Object.keys(zip.files)
      .filter((name) => /\.(xhtml|html|htm)$/i.test(name) && !name.includes('__MACOSX'))
      .sort();
    const segments: ExtractedSegment[] = [];
    for (let i = 0; i < chapterFiles.length; i++) {
      const html = await zip.files[chapterFiles[i]].async('string');
      const text = normalizeText(stripHtmlTags(html));
      if (text) {
        segments.push({
          sourceLocation: `Chapter ${i + 1}`,
          locationType: 'chapter',
          locationIndex: i + 1,
          rawText: text,
        });
      }
    }
    if (segments.length === 0) throw new Error('EPUB archive contains no readable XHTML chapters.');
    return {
      segments,
      ocrUsed: false,
      isScannedPdf: false,
      totalPages: segments.length,
      pagesProcessed: segments.length,
      pagesFailed: 0,
      failedPages: [],
    };
  }

  if (['png', 'jpeg', 'webp', 'tiff'].includes(format)) {
    if (!ocrEnabled) {
      throw new Error('Image OCR is disabled in your Document Processing settings.');
    }
    if (options?.reportProgress && options?.documentId) {
      updateDocumentProgress(options.documentId, {
        processingStage: 'ocr_processing',
        ocrUsed: true,
        ocrProgress: 10,
      });
    }
    const segments = await extractImageOcrSegments(buf);
    if (!segments[0]?.rawText) {
      throw new Error('Tesseract OCR completed but detected no readable text in this image.');
    }
    if (options?.reportProgress && options?.documentId) {
      updateDocumentProgress(options.documentId, {
        ocrProgress: 100,
        pagesProcessed: 1,
        pagesFailed: 0,
      });
    }
    return {
      segments,
      ocrUsed: true,
      isScannedPdf: false,
      totalPages: 1,
      pagesProcessed: 1,
      pagesFailed: 0,
      failedPages: [],
    };
  }

  if (format === 'zip') {
    if (depth > 0) {
      throw new Error('Nested archive extraction is blocked for security.');
    }
    const zip = await JSZip.loadAsync(buf);
    const entryNames = Object.keys(zip.files).filter((n) => !zip.files[n].dir && !n.includes('__MACOSX'));
    if (entryNames.length === 0) {
      throw new Error('ZIP archive contains no files.');
    }
    if (entryNames.length > MAX_ARCHIVE_ENTRIES) {
      throw new Error(`Archive rejected: contains ${entryNames.length} entries (limit is ${MAX_ARCHIVE_ENTRIES}).`);
    }

    let totalUncompressed = 0;
    const segments: ExtractedSegment[] = [];
    let anyOcr = false;

    for (let i = 0; i < entryNames.length; i++) {
      const entryName = entryNames[i];
      if (entryName.includes('..') || path.isAbsolute(entryName)) {
        throw new Error(`Archive rejected due to unsafe path traversal entry: ${entryName}`);
      }
      const entryBuf = await zip.files[entryName].async('nodebuffer');
      totalUncompressed += entryBuf.length;
      if (totalUncompressed > MAX_ARCHIVE_TOTAL_BYTES) {
        throw new Error('Archive rejected: uncompressed size exceeds 50 MB safety limit.');
      }
      if (buf.length > 0 && totalUncompressed / buf.length > MAX_COMPRESSION_RATIO) {
        throw new Error('Archive rejected: suspicious compression ratio detected (archive bomb protection).');
      }

      const check = validateUploadedFile(path.basename(entryName), '', entryBuf);
      if (!check.valid || check.detectedFormat === 'zip') continue;

      try {
        const inner = await extractSegmentsByFormat(check.detectedFormat, entryBuf, ocrEnabled, {
          depth: depth + 1,
          reportProgress: false,
        });
        if (inner.ocrUsed) anyOcr = true;
        for (const s of inner.segments) {
          segments.push({
            sourceLocation: `Archive (${path.basename(entryName)}) · ${s.sourceLocation}`,
            locationType: 'archive_entry',
            locationIndex: segments.length + 1,
            rawText: s.rawText,
          });
        }
      } catch {
        // Skip unreadable inner archive entry while continuing valid siblings
      }
    }

    if (segments.length === 0) {
      throw new Error('No supported readable documents could be extracted from this ZIP archive.');
    }
    return {
      segments,
      ocrUsed: anyOcr,
      isScannedPdf: false,
      totalPages: segments.length,
      pagesProcessed: segments.length,
      pagesFailed: 0,
      failedPages: [],
    };
  }

  // Text-based documents: txt, md, rtf, html, json, xml, code
  const raw = buf.toString('utf8');
  let text = raw;
  if (format === 'html') {
    text = stripHtmlTags(raw);
  } else if (format === 'rtf') {
    text = stripRtf(raw);
  } else if (format === 'doc' && raw.startsWith('{\\rtf')) {
    text = stripRtf(raw);
  } else if (format === 'json') {
    try {
      text = JSON.stringify(JSON.parse(raw), null, 2);
    } catch {
      text = raw;
    }
  } else if (format === 'xml') {
    const parser = new XMLParser({ ignoreAttributes: false });
    const parsed = parser.parse(raw);
    const strings: string[] = [];
    collectXmlStrings(parsed, strings);
    text = strings.length > 0 ? strings.join('\n') : raw;
  }

  const normalized = normalizeText(text);
  if (!normalized) {
    throw new Error('Document produced no readable text content.');
  }

  const segments: ExtractedSegment[] = [];
  const sectionSize = 3000;
  for (let i = 0; i < normalized.length; i += sectionSize) {
    const idx = Math.floor(i / sectionSize) + 1;
    segments.push({
      sourceLocation: `Section ${idx}`,
      locationType: 'section',
      locationIndex: idx,
      rawText: normalized.slice(i, i + sectionSize),
    });
  }

  return {
    segments,
    ocrUsed: false,
    isScannedPdf: false,
    totalPages: segments.length,
    pagesProcessed: segments.length,
    pagesFailed: 0,
    failedPages: [],
  };
}

export async function runDocumentProcessingJob(params: {
  documentId: string;
  userId: string;
  originalFilename: string;
  detectedFormat: string;
  targetFilePath: string;
  workflowId: string;
  ipAddress?: string | null;
}): Promise<ProcessDocumentOutcome> {
  if (activeProcessingJobs.has(params.documentId)) {
    throw new Error('Document is already being processed.');
  }

  activeProcessingJobs.add(params.documentId);

  try {
    const settings = db.prepare(`
      SELECT ocr_enabled, chunk_size, chunk_overlap, ollama_base_url, embedding_model
      FROM user_settings WHERE user_id = ?
    `).get(params.userId) as {
      ocr_enabled: number;
      chunk_size: number;
      chunk_overlap: number;
      ollama_base_url: string;
      embedding_model: string;
    } | undefined;

    updateDocumentProgress(params.documentId, {
      processingStatus: 'processing',
      processingStage: 'processing',
      extractionStatus: 'processing',
      indexingStatus: 'pending',
      errorDetails: null,
    });

    updateDocumentProgress(params.documentId, {
      processingStage: 'extracting',
    });

    const buffer = await fs.readFile(params.targetFilePath);

    const extracted = await extractSegmentsByFormat(
      params.detectedFormat,
      buffer,
      Boolean(settings?.ocr_enabled ?? 1),
      {
        confinedPath: params.targetFilePath,
        documentId: params.documentId,
        reportProgress: true,
      }
    );

    updateDocumentProgress(params.documentId, {
      processingStage: 'chunking',
      pageCount: extracted.totalPages,
      pagesProcessed: extracted.pagesProcessed,
      pagesFailed: extracted.pagesFailed,
      failedPages: extracted.failedPages,
      ocrUsed: extracted.ocrUsed,
      isScannedPdf: extracted.isScannedPdf,
      ocrProgress: extracted.ocrUsed ? 100 : 0,
    });

    const chunks = chunkSegments(
      extracted.segments,
      settings?.chunk_size ?? 900,
      settings?.chunk_overlap ?? 150
    );

    if (chunks.length === 0) {
      throw new Error('Extraction produced zero indexable chunks.');
    }

    updateDocumentProgress(params.documentId, {
      processingStage: 'embedding',
    });

    // Attempt Ollama embeddings if reachable (short bounded timeout); hybrid sparse vectors remain active
    let embeddings: Array<number[] | null> = chunks.map(() => null);
    if (settings?.ollama_base_url && settings?.embedding_model) {
      const checkedUrl = validateOllamaUrl(settings.ollama_base_url);
      if (checkedUrl.valid && checkedUrl.normalized) {
        try {
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), 3500);
          const res = await fetch(`${checkedUrl.normalized}/api/embed`, {
            method: 'POST',
            headers: buildOllamaAuthHeaders({ 'Content-Type': 'application/json' }),
            body: JSON.stringify({
              model: settings.embedding_model,
              input: chunks.slice(0, 48).map((c) => c.content),
            }),
            signal: controller.signal,
          });
          clearTimeout(timer);
          if (res.ok) {
            const data = (await res.json()) as { embeddings?: number[][] };
            if (Array.isArray(data.embeddings)) {
              embeddings = chunks.map((_, idx) => data.embeddings?.[idx] ?? null);
            }
          }
        } catch {
          // Ollama offline or embedding model unavailable; hybrid BM25/TF-IDF index remains active
        }
      }
    }

    updateDocumentProgress(params.documentId, {
      processingStage: 'indexing',
      indexingStatus: 'indexing',
    });

    // Ensure document wasn't deleted while OCR was in progress
    const stillExists = db.prepare('SELECT id FROM documents WHERE id = ? AND user_id = ?').get(params.documentId, params.userId);
    if (!stillExists) {
      return {
        documentId: params.documentId,
        status: 'failed',
        processingStage: 'failed',
        pageCount: 0,
        pagesProcessed: 0,
        pagesFailed: 0,
        failedPages: [],
        chunkCount: 0,
        ocrUsed: extracted.ocrUsed,
        isScannedPdf: extracted.isScannedPdf,
        errorDetails: 'Document was deleted during processing',
      };
    }

    const partialWarning =
      extracted.pagesFailed > 0
        ? `Partial extraction: ${extracted.pagesProcessed}/${extracted.totalPages} page(s) indexed; failed page(s): ${extracted.failedPages.map((f) => f.page).join(', ')}.`
        : null;

    db.exec('BEGIN;');
    try {
      db.prepare('DELETE FROM document_chunks WHERE document_id = ?').run(params.documentId);
      db.prepare('DELETE FROM document_texts WHERE document_id = ?').run(params.documentId);

      const insertText = db.prepare(`
        INSERT INTO document_texts (id, document_id, source_location, location_type, location_index, raw_text, normalized_text, char_count)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `);

      for (const seg of extracted.segments) {
        const norm = normalizeText(seg.rawText);
        insertText.run(
          `dt_${crypto.randomUUID()}`,
          params.documentId,
          seg.sourceLocation,
          seg.locationType,
          seg.locationIndex,
          seg.rawText,
          norm,
          norm.length
        );
      }

      const insertChunk = db.prepare(`
        INSERT INTO document_chunks (id, document_id, user_id, chunk_index, source_location, location_index, content, token_estimate, embedding_json, tf_vector_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);

      chunks.forEach((chunk, idx) => {
        const tf = buildTermFrequencyVector(chunk.content);
        const emb = embeddings[idx];
        insertChunk.run(
          `chk_${crypto.randomUUID()}`,
          params.documentId,
          params.userId,
          idx,
          chunk.sourceLocation,
          chunk.locationIndex,
          chunk.content,
          estimateTokens(chunk.content),
          emb ? JSON.stringify(emb) : null,
          JSON.stringify(tf)
        );
      });

      db.prepare(`
        UPDATE documents
        SET page_count = ?,
            processing_status = 'completed',
            processing_stage = 'completed',
            extraction_status = ?,
            indexing_status = 'indexed',
            ocr_used = ?,
            is_scanned_pdf = ?,
            ocr_progress = ?,
            pages_processed = ?,
            pages_failed = ?,
            failed_pages_json = ?,
            error_details = ?,
            processed_at = datetime('now')
        WHERE id = ?
      `).run(
        extracted.totalPages,
        extracted.pagesFailed > 0 ? 'partial' : 'completed',
        extracted.ocrUsed ? 1 : 0,
        extracted.isScannedPdf ? 1 : 0,
        extracted.ocrUsed ? 100 : 0,
        extracted.pagesProcessed,
        extracted.pagesFailed,
        JSON.stringify(extracted.failedPages),
        partialWarning,
        params.documentId
      );

      db.exec('COMMIT;');
    } catch (dbErr) {
      db.exec('ROLLBACK;');
      throw dbErr;
    }

    rebuildUserKnowledgeGraph(params.userId);

    recordAuditLog({
      userId: params.userId,
      workflowId: params.workflowId,
      action: 'document_processed',
      entityType: 'document',
      entityId: params.documentId,
      status: extracted.pagesFailed > 0 ? 'warning' : 'success',
      details: {
        filename: params.originalFilename,
        format: params.detectedFormat,
        totalPages: extracted.totalPages,
        pagesProcessed: extracted.pagesProcessed,
        pagesFailed: extracted.pagesFailed,
        chunks: chunks.length,
        ocrUsed: extracted.ocrUsed,
        isScannedPdf: extracted.isScannedPdf,
      },
      ipAddress: params.ipAddress,
    });

    return {
      documentId: params.documentId,
      status: 'completed',
      processingStage: 'completed',
      pageCount: extracted.totalPages,
      pagesProcessed: extracted.pagesProcessed,
      pagesFailed: extracted.pagesFailed,
      failedPages: extracted.failedPages,
      chunkCount: chunks.length,
      ocrUsed: extracted.ocrUsed,
      isScannedPdf: extracted.isScannedPdf,
      errorDetails: partialWarning || undefined,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Document processing failed';
    db.prepare(`
      UPDATE documents
      SET processing_status = 'failed',
          processing_stage = 'failed',
          extraction_status = 'failed',
          indexing_status = 'failed',
          error_details = ?,
          processed_at = datetime('now')
      WHERE id = ?
    `).run(message, params.documentId);

    recordAuditLog({
      userId: params.userId,
      workflowId: params.workflowId,
      action: 'document_processing_failed',
      entityType: 'document',
      entityId: params.documentId,
      status: 'failed',
      details: { filename: params.originalFilename, error: message },
      ipAddress: params.ipAddress,
    });

    return {
      documentId: params.documentId,
      status: 'failed',
      processingStage: 'failed',
      pageCount: 0,
      pagesProcessed: 0,
      pagesFailed: 0,
      failedPages: [],
      chunkCount: 0,
      ocrUsed: false,
      isScannedPdf: false,
      errorDetails: message,
    };
  } finally {
    activeProcessingJobs.delete(params.documentId);
  }
}

export async function enqueueUploadedDocument(params: {
  userId: string;
  originalFilename: string;
  mimeType: string;
  buffer: Buffer;
  ipAddress?: string | null;
  awaitCompletion?: boolean;
}): Promise<ProcessDocumentOutcome> {
  const workflowId = `wf_${crypto.randomUUID()}`;
  const settings = db.prepare(`
    SELECT max_upload_mb
    FROM user_settings WHERE user_id = ?
  `).get(params.userId) as { max_upload_mb: number } | undefined;

  const maxBytes = (settings?.max_upload_mb ?? 25) * 1024 * 1024;
  if (params.buffer.length > maxBytes) {
    throw new Error(`File size exceeds your configured limit of ${settings?.max_upload_mb ?? 25} MB.`);
  }

  const validation = validateUploadedFile(params.originalFilename, params.mimeType, params.buffer);
  if (!validation.valid) {
    recordAuditLog({
      userId: params.userId,
      workflowId,
      action: 'document_upload_rejected',
      entityType: 'document',
      status: 'blocked',
      details: { filename: params.originalFilename, reason: validation.reason },
      ipAddress: params.ipAddress,
    });
    throw new Error(validation.reason || 'Unsupported or invalid file.');
  }

  const sha256Hash = crypto.createHash('sha256').update(params.buffer).digest('hex');

  const duplicate = db.prepare(`
    SELECT id, original_filename FROM documents
    WHERE user_id = ? AND sha256_hash = ? AND processing_status = 'completed'
  `).get(params.userId, sha256Hash) as { id: string; original_filename: string } | undefined;

  if (duplicate) {
    recordAuditLog({
      userId: params.userId,
      workflowId,
      action: 'document_duplicate_rejected',
      entityType: 'document',
      entityId: duplicate.id,
      status: 'blocked',
      details: { filename: params.originalFilename, existingFilename: duplicate.original_filename },
      ipAddress: params.ipAddress,
    });
    throw new Error(`Duplicate document detected: identical content already uploaded as "${duplicate.original_filename}".`);
  }

  const documentId = `doc_${crypto.randomUUID()}`;
  const safeExt = path.extname(params.originalFilename).toLowerCase().replace(/[^a-z0-9.]/g, '') || `.${validation.detectedFormat}`;
  const storedFilename = `${documentId}${safeExt}`;
  const userDir = resolveConfinedPath(UPLOADS_DIR, params.userId);
  await fs.mkdir(userDir, { recursive: true });
  const targetFilePath = resolveConfinedPath(userDir, storedFilename);
  await fs.writeFile(targetFilePath, params.buffer);

  db.prepare(`
    INSERT INTO documents (
      id, user_id, original_filename, stored_filename, mime_type, detected_format,
      file_size, sha256_hash, page_count, processing_status, processing_stage,
      extraction_status, indexing_status, ocr_progress, pages_processed, pages_failed,
      is_scanned_pdf, failed_pages_json, metadata_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, 'processing', 'uploaded', 'pending', 'pending', 0, 0, 0, 0, '[]', ?)
  `).run(
    documentId,
    params.userId,
    params.originalFilename,
    storedFilename,
    params.mimeType || 'application/octet-stream',
    validation.detectedFormat,
    params.buffer.length,
    sha256Hash,
    JSON.stringify({ category: validation.category })
  );

  const jobPromise = runDocumentProcessingJob({
    documentId,
    userId: params.userId,
    originalFilename: params.originalFilename,
    detectedFormat: validation.detectedFormat,
    targetFilePath,
    workflowId,
    ipAddress: params.ipAddress,
  });

  if (params.awaitCompletion) {
    return await jobPromise;
  }

  void jobPromise.catch((err) => {
    console.error(`Background document processing error for ${documentId}:`, err);
  });

  return {
    documentId,
    status: 'uploaded',
    processingStage: 'uploaded',
    pageCount: 1,
    pagesProcessed: 0,
    pagesFailed: 0,
    failedPages: [],
    chunkCount: 0,
    ocrUsed: false,
    isScannedPdf: false,
  };
}

export async function retryDocumentProcessing(params: {
  documentId: string;
  userId: string;
  ipAddress?: string | null;
  awaitCompletion?: boolean;
}): Promise<ProcessDocumentOutcome> {
  if (activeProcessingJobs.has(params.documentId)) {
    throw new Error('Processing is already in progress for this document.');
  }

  const doc = db.prepare(`
    SELECT id, user_id, original_filename, stored_filename, detected_format
    FROM documents
    WHERE id = ? AND user_id = ?
  `).get(params.documentId, params.userId) as {
    id: string;
    user_id: string;
    original_filename: string;
    stored_filename: string;
    detected_format: string;
  } | undefined;

  if (!doc) {
    throw new Error('Document not found');
  }

  const userDir = resolveConfinedPath(UPLOADS_DIR, params.userId);
  const targetFilePath = resolveConfinedPath(userDir, doc.stored_filename);
  await fs.access(targetFilePath);

  db.exec('BEGIN;');
  try {
    db.prepare('DELETE FROM document_chunks WHERE document_id = ?').run(doc.id);
    db.prepare('DELETE FROM document_texts WHERE document_id = ?').run(doc.id);
    db.prepare(`
      UPDATE documents
      SET processing_status = 'processing',
          processing_stage = 'uploaded',
          extraction_status = 'pending',
          indexing_status = 'pending',
          ocr_used = 0,
          is_scanned_pdf = 0,
          ocr_progress = 0,
          pages_processed = 0,
          pages_failed = 0,
          failed_pages_json = '[]',
          error_details = NULL,
          processed_at = NULL
      WHERE id = ?
    `).run(doc.id);
    db.exec('COMMIT;');
  } catch (err) {
    db.exec('ROLLBACK;');
    throw err;
  }

  rebuildUserKnowledgeGraph(params.userId);

  const workflowId = `wf_${crypto.randomUUID()}`;
  const jobPromise = runDocumentProcessingJob({
    documentId: doc.id,
    userId: params.userId,
    originalFilename: doc.original_filename,
    detectedFormat: doc.detected_format,
    targetFilePath,
    workflowId,
    ipAddress: params.ipAddress,
  });

  if (params.awaitCompletion) {
    return await jobPromise;
  }

  void jobPromise.catch((err) => {
    console.error(`Retry processing error for ${doc.id}:`, err);
  });

  return {
    documentId: doc.id,
    status: 'uploaded',
    processingStage: 'uploaded',
    pageCount: 1,
    pagesProcessed: 0,
    pagesFailed: 0,
    failedPages: [],
    chunkCount: 0,
    ocrUsed: false,
    isScannedPdf: false,
  };
}
