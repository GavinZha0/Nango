/**
 * Chat attachment policy — shared client/server allowlist, size limits,
 * and inline-text formatting for built-in agent chats.
 */

export const CHAT_ATTACHMENT_IMAGE_MAX_BYTES_KEY =
  "chat.attachment.image_max_bytes" as const;
export const CHAT_ATTACHMENT_TEXT_MAX_BYTES_KEY =
  "chat.attachment.text_max_bytes" as const;
export const CHAT_ATTACHMENT_SESSION_FILE_MAX_BYTES_KEY =
  "chat.attachment.session_file_max_bytes" as const;

export const DEFAULT_CHAT_ATTACHMENT_IMAGE_MAX_BYTES = 5 * 1024 * 1024; // 5 MiB
export const DEFAULT_CHAT_ATTACHMENT_TEXT_MAX_BYTES = 256 * 1024; // 256 KiB
export const DEFAULT_CHAT_ATTACHMENT_SESSION_FILE_MAX_BYTES = 20 * 1024 * 1024; // 20 MiB
/** Text files up to 64 KiB stay inline for 1-turn speed; larger text files use session-file references. */
export const INLINE_TEXT_ATTACHMENT_THRESHOLD_BYTES = 64 * 1024;
export const MAX_CHAT_ATTACHMENTS_PER_MESSAGE = 5;

export const SESSION_FILE_URL_PREFIX = "nango-session-file://" as const;

export type ChatAttachmentKind = "image" | "text" | "document";

export interface ChatAttachmentLimits {
  imageMaxBytes: number;
  textMaxBytes: number;
  sessionFileMaxBytes: number;
  maxAttachmentsPerMessage: number;
}

export const DEFAULT_CHAT_ATTACHMENT_LIMITS: ChatAttachmentLimits = {
  imageMaxBytes: DEFAULT_CHAT_ATTACHMENT_IMAGE_MAX_BYTES,
  textMaxBytes: DEFAULT_CHAT_ATTACHMENT_TEXT_MAX_BYTES,
  sessionFileMaxBytes: DEFAULT_CHAT_ATTACHMENT_SESSION_FILE_MAX_BYTES,
  maxAttachmentsPerMessage: MAX_CHAT_ATTACHMENTS_PER_MESSAGE,
};

export const ALLOWED_IMAGE_MIME_TYPES = [
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
] as const;

export const ALLOWED_IMAGE_EXTENSIONS = [
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".gif",
] as const;

export const ALLOWED_TEXT_EXTENSIONS = [
  ".txt",
  ".md",
  ".csv",
  ".tsv",
  ".json",
  ".jsonl",
  ".xml",
  ".yaml",
  ".yml",
  ".toml",
  ".ini",
  ".conf",
  ".log",
  ".sql",
  ".html",
  ".css",
  ".js",
  ".ts",
  ".tsx",
  ".jsx",
  ".py",
  ".sh",
  ".go",
  ".java",
  ".rs",
  ".c",
  ".cpp",
  ".h",
] as const;

export const ALLOWED_DOCUMENT_EXTENSIONS = [
  ".pdf",
  ".doc",
  ".docx",
  ".xls",
  ".xlsx",
  ".ppt",
  ".pptx",
  ".rtf",
  ".odt",
  ".ods",
  ".odp",
] as const;

const IMAGE_MIME_SET: ReadonlySet<string> = new Set(ALLOWED_IMAGE_MIME_TYPES);
const IMAGE_EXT_SET: ReadonlySet<string> = new Set(ALLOWED_IMAGE_EXTENSIONS);
const TEXT_EXT_SET: ReadonlySet<string> = new Set(ALLOWED_TEXT_EXTENSIONS);
const DOCUMENT_EXT_SET: ReadonlySet<string> = new Set(ALLOWED_DOCUMENT_EXTENSIONS);

const EXT_TO_IMAGE_MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
};

const EXT_TO_CODE_LANG: Record<string, string> = {
  ".md": "markdown",
  ".csv": "csv",
  ".tsv": "tsv",
  ".json": "json",
  ".jsonl": "json",
  ".xml": "xml",
  ".yaml": "yaml",
  ".yml": "yaml",
  ".toml": "toml",
  ".ini": "ini",
  ".sql": "sql",
  ".html": "html",
  ".css": "css",
  ".js": "javascript",
  ".ts": "typescript",
  ".tsx": "tsx",
  ".jsx": "jsx",
  ".py": "python",
  ".sh": "bash",
  ".go": "go",
  ".java": "java",
  ".rs": "rust",
  ".c": "c",
  ".cpp": "cpp",
  ".h": "c",
};

/** Value passed to `<input accept>` and CopilotKit's `attachments.accept`. */
export const CHAT_ATTACHMENT_ACCEPT: string = [
  ...ALLOWED_IMAGE_MIME_TYPES,
  ...ALLOWED_IMAGE_EXTENSIONS,
  ...ALLOWED_TEXT_EXTENSIONS,
  ...ALLOWED_DOCUMENT_EXTENSIONS,
].join(",");

function getLowerExtension(filename: string | null | undefined): string {
  if (!filename) return "";
  const base = filename.trim().split(/[\\/]/).pop() ?? "";
  const dot = base.lastIndexOf(".");
  if (dot <= 0) return "";
  return base.slice(dot).toLowerCase();
}

/**
 * Classify a file into `"image"`, `"text"`, `"document"`, or `null` (rejected).
 * Rejects SVG images and non-whitelisted executable/archive types.
 */
export function classifyChatAttachment(
  filename: string | null | undefined,
  mimeType: string | null | undefined,
): ChatAttachmentKind | null {
  const mime = (mimeType ?? "").trim().toLowerCase().split(";")[0] ?? "";
  const ext = getLowerExtension(filename);

  if (IMAGE_MIME_SET.has(mime)) return "image";
  if (ext && IMAGE_EXT_SET.has(ext) && (!mime || mime === "application/octet-stream")) {
    return "image";
  }

  if (ext && TEXT_EXT_SET.has(ext)) return "text";
  if (ext && DOCUMENT_EXT_SET.has(ext)) return "document";
  // Allow extensionless plain-text pastes if MIME is explicitly text/plain.
  if (!ext && mime === "text/plain") return "text";

  return null;
}

/** Normalize MIME type so empty Windows browser MIME strings stay valid downstream. */
export function resolveChatAttachmentMimeType(
  filename: string | null | undefined,
  mimeType: string | null | undefined,
  kind: ChatAttachmentKind,
): string {
  const mime = (mimeType ?? "").trim().toLowerCase().split(";")[0] ?? "";
  const ext = getLowerExtension(filename);

  if (kind === "image") {
    if (IMAGE_MIME_SET.has(mime)) return mime;
    return EXT_TO_IMAGE_MIME[ext] ?? "image/png";
  }

  if (kind === "document") {
    if (mime && mime !== "application/octet-stream") return mime;
    if (ext === ".pdf") return "application/pdf";
    return "application/octet-stream";
  }

  if (mime.startsWith("text/")) return mime;
  if (mime === "application/json" || mime === "application/xml") return mime;
  return "text/plain";
}

/** Parse the grant ID from a `nango-session-file://<id>` attachment URL. */
export function parseSessionFileId(url: string | null | undefined): string | null {
  if (!url || !url.startsWith(SESSION_FILE_URL_PREFIX)) return null;
  const id = url.slice(SESSION_FILE_URL_PREFIX.length).trim();
  return /^[a-zA-Z0-9_-]{8,64}$/.test(id) ? id : null;
}

/** Compact prompt reference for session-attached files (avoids inlining large bodies). */
export function formatSessionFileReference(info: {
  filename: string;
  absPath: string;
  sizeBytes: number;
  kind: "text" | "document";
}): string {
  const sizeLabel = formatAttachmentByteLimit(info.sizeBytes);
  const hint =
    info.kind === "text"
      ? "Use `read_file` (with `offset`/`limit` pagination) or `grep_files` on this path to inspect it."
      : "This is a binary/office document. Pass this path to an enabled document MCP server (e.g. MarkItDown / Excel) or document skill to read it.";
  return `[Attached file (read-only): "${info.filename}" (${sizeLabel}) at path: ${info.absPath}. ${hint}]`;
}

/** Compute exact decoded byte length of a base64 string without allocating a Buffer. */
export function estimateBase64ByteLength(base64: string): number {
  const clean = base64.replace(/\s+/g, "");
  if (clean.length === 0) return 0;
  let padding = 0;
  if (clean.endsWith("==")) padding = 2;
  else if (clean.endsWith("=")) padding = 1;
  return Math.max(0, Math.floor((clean.length * 3) / 4) - padding);
}

/** Format byte limits concisely for user-facing error messages. */
export function formatAttachmentByteLimit(bytes: number): string {
  if (bytes >= 1024 * 1024) {
    const mb = bytes / (1024 * 1024);
    return Number.isInteger(mb) ? `${mb} MB` : `${mb.toFixed(1)} MB`;
  }
  if (bytes >= 1024) {
    const kb = bytes / 1024;
    return Number.isInteger(kb) ? `${kb} KB` : `${kb.toFixed(1)} KB`;
  }
  return `${bytes} B`;
}

/**
 * Wrap decoded text file content in a fence longer than any internal backtick
 * run so Markdown/code files cannot break out of the attachment block.
 */
export function formatInlineTextAttachment(
  filename: string,
  content: string,
): string {
  const safeName = filename.trim() || "file.txt";
  const ext = getLowerExtension(safeName);
  const lang = EXT_TO_CODE_LANG[ext] ?? "text";

  let maxTicks = 2;
  const matches = content.match(/`+/g);
  if (matches) {
    for (const run of matches) {
      if (run.length > maxTicks) maxTicks = run.length;
    }
  }
  const fence = "`".repeat(maxTicks + 1);
  return `[Attached file: ${safeName}]\n${fence}${lang}\n${content}\n${fence}`;
}
