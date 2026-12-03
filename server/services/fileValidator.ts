import path from 'node:path';

export interface FileValidationResult {
  valid: boolean;
  detectedFormat: string;
  category: 'document' | 'spreadsheet' | 'presentation' | 'image' | 'structured' | 'archive' | 'unsupported';
  reason?: string;
}

const SUPPORTED_EXTENSIONS = new Set([
  'pdf', 'doc', 'docx', 'txt', 'rtf', 'odt', 'md', 'markdown', 'html', 'htm',
  'xls', 'xlsx', 'csv', 'ods',
  'ppt', 'pptx', 'odp',
  'jpg', 'jpeg', 'png', 'webp', 'tiff', 'tif',
  'json', 'xml', 'epub',
  'ts', 'tsx', 'js', 'jsx', 'py', 'sql', 'yaml', 'yml', 'log', 'ini', 'cfg', 'env',
  'zip',
]);

const BLOCKED_EXTENSIONS = new Set([
  'exe', 'dll', 'so', 'dylib', 'bin', 'msi', 'bat', 'cmd', 'sh', 'bash', 'ps1', 'vbs', 'jar', 'app', 'dmg', 'iso',
]);

function startsWithBytes(buf: Buffer, bytes: number[], offset = 0): boolean {
  if (buf.length < offset + bytes.length) return false;
  for (let i = 0; i < bytes.length; i++) {
    if (buf[offset + i] !== bytes[i]) return false;
  }
  return true;
}

function isExecutableSignature(buf: Buffer): boolean {
  // MZ (PE/EXE/DLL), ELF, Mach-O
  if (startsWithBytes(buf, [0x4d, 0x5a])) return true;
  if (startsWithBytes(buf, [0x7f, 0x45, 0x4c, 0x46])) return true;
  if (startsWithBytes(buf, [0xfe, 0xed, 0xfa, 0xce]) || startsWithBytes(buf, [0xfe, 0xed, 0xfa, 0xcf])) return true;
  if (startsWithBytes(buf, [0xcf, 0xfa, 0xed, 0xfe]) || startsWithBytes(buf, [0xce, 0xfa, 0xed, 0xfe])) return true;
  return false;
}

function looksLikeReadableText(buf: Buffer): boolean {
  if (buf.length === 0) return false;
  const sample = buf.subarray(0, Math.min(buf.length, 8192));
  let nullBytes = 0;
  let controlBytes = 0;
  for (let i = 0; i < sample.length; i++) {
    const b = sample[i];
    if (b === 0) {
      nullBytes++;
    } else if (b < 32 && b !== 9 && b !== 10 && b !== 13) {
      controlBytes++;
    }
  }
  if (nullBytes > 0) return false;
  if (controlBytes / sample.length > 0.05) return false;
  return true;
}

export function validateUploadedFile(filename: string, mimeType: string, buf: Buffer): FileValidationResult {
  if (!buf || buf.length === 0) {
    return { valid: false, detectedFormat: 'empty', category: 'unsupported', reason: 'Uploaded file is empty (0 bytes).' };
  }

  const ext = path.extname(filename).toLowerCase().replace(/^\./, '');
  if (!ext || BLOCKED_EXTENSIONS.has(ext) || !SUPPORTED_EXTENSIONS.has(ext)) {
    return {
      valid: false,
      detectedFormat: ext || 'unknown',
      category: 'unsupported',
      reason: `File extension ".${ext || 'none'}" is not supported. Supported formats include PDF, DOCX, TXT, MD, RTF, ODT, HTML, XLSX, XLS, ODS, CSV, PPTX, ODP, PNG, JPG, WEBP, TIFF, JSON, XML, EPUB, code files, and safe ZIP archives.`,
    };
  }

  if (isExecutableSignature(buf)) {
    return {
      valid: false,
      detectedFormat: 'executable',
      category: 'unsupported',
      reason: 'Rejected executable binary signature masquerading as a document.',
    };
  }

  // Signature verification by format
  if (ext === 'pdf') {
    const header = buf.subarray(0, 1024).toString('latin1');
    if (!header.includes('%PDF-')) {
      return { valid: false, detectedFormat: 'invalid_pdf', category: 'unsupported', reason: 'File has .pdf extension but lacks a valid %PDF- file signature.' };
    }
    return { valid: true, detectedFormat: 'pdf', category: 'document' };
  }

  if (['docx', 'xlsx', 'pptx', 'odt', 'ods', 'odp', 'epub', 'zip'].includes(ext)) {
    const isZip = startsWithBytes(buf, [0x50, 0x4b, 0x03, 0x04]) || startsWithBytes(buf, [0x50, 0x4b, 0x05, 0x06]);
    if (!isZip) {
      return { valid: false, detectedFormat: `invalid_${ext}`, category: 'unsupported', reason: `File has .${ext} extension but does not match a valid ZIP/OOXML container signature.` };
    }
    const category =
      ext === 'xlsx' || ext === 'ods' ? 'spreadsheet'
        : ext === 'pptx' || ext === 'odp' ? 'presentation'
          : ext === 'zip' ? 'archive'
            : ext === 'epub' ? 'structured'
              : 'document';
    return { valid: true, detectedFormat: ext, category };
  }

  if (['doc', 'xls', 'ppt'].includes(ext)) {
    const isOle2 = startsWithBytes(buf, [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
    const isZip = startsWithBytes(buf, [0x50, 0x4b, 0x03, 0x04]);
    const isTextRtf = ext === 'doc' && buf.subarray(0, 5).toString('ascii') === '{\\rtf';
    if (!isOle2 && !isZip && !isTextRtf && !(ext === 'xls' && looksLikeReadableText(buf))) {
      return { valid: false, detectedFormat: `invalid_${ext}`, category: 'unsupported', reason: `File has .${ext} extension but lacks a valid legacy Office OLE2 or container signature.` };
    }
    if (ext === 'ppt') {
      return { valid: false, detectedFormat: 'ppt', category: 'unsupported', reason: 'Legacy binary .ppt (97-2003) cannot be reliably parsed without LibreOffice; please convert to .pptx or .pdf.' };
    }
    if (ext === 'doc' && !isTextRtf) {
      return { valid: false, detectedFormat: 'doc', category: 'unsupported', reason: 'Legacy binary .doc (97-2003) cannot be reliably parsed without antiword/LibreOffice; please save as .docx or .pdf.' };
    }
    return { valid: true, detectedFormat: ext, category: ext === 'xls' ? 'spreadsheet' : 'document' };
  }

  if (ext === 'png') {
    if (!startsWithBytes(buf, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
      return { valid: false, detectedFormat: 'invalid_png', category: 'unsupported', reason: 'Invalid PNG magic signature.' };
    }
    return { valid: true, detectedFormat: 'png', category: 'image' };
  }

  if (ext === 'jpg' || ext === 'jpeg') {
    if (!startsWithBytes(buf, [0xff, 0xd8, 0xff])) {
      return { valid: false, detectedFormat: 'invalid_jpeg', category: 'unsupported', reason: 'Invalid JPEG magic signature.' };
    }
    return { valid: true, detectedFormat: 'jpeg', category: 'image' };
  }

  if (ext === 'webp') {
    if (!(buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP')) {
      return { valid: false, detectedFormat: 'invalid_webp', category: 'unsupported', reason: 'Invalid WEBP RIFF/WEBP signature.' };
    }
    return { valid: true, detectedFormat: 'webp', category: 'image' };
  }

  if (ext === 'tiff' || ext === 'tif') {
    const validTiff = startsWithBytes(buf, [0x49, 0x49, 0x2a, 0x00]) || startsWithBytes(buf, [0x4d, 0x4d, 0x00, 0x2a]);
    if (!validTiff) {
      return { valid: false, detectedFormat: 'invalid_tiff', category: 'unsupported', reason: 'Invalid TIFF byte-order signature.' };
    }
    return { valid: true, detectedFormat: 'tiff', category: 'image' };
  }

  // Text-based formats
  if (!looksLikeReadableText(buf)) {
    return {
      valid: false,
      detectedFormat: 'binary_masked_as_text',
      category: 'unsupported',
      reason: `File ".${ext}" contains binary/null bytes and is not valid readable text.`,
    };
  }

  if (ext === 'csv') return { valid: true, detectedFormat: 'csv', category: 'spreadsheet' };
  if (ext === 'json' || ext === 'xml') return { valid: true, detectedFormat: ext, category: 'structured' };
  if (['txt', 'md', 'markdown', 'rtf', 'html', 'htm'].includes(ext)) {
    return { valid: true, detectedFormat: ext === 'markdown' ? 'md' : ext === 'htm' ? 'html' : ext, category: 'document' };
  }

  // Plain-text code/config files
  if (mimeType && mimeType.startsWith('application/x-msdownload')) {
    return { valid: false, detectedFormat: 'executable', category: 'unsupported', reason: 'Executable MIME type rejected.' };
  }
  return { valid: true, detectedFormat: ext, category: 'structured' };
}
