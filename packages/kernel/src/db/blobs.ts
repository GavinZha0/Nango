import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createId, type BlobRef } from "@nango/shared";

const DEFAULT_THRESHOLD_BYTES = 8 * 1024;
const PREVIEW_CHARS = 400;

// Content-addressed blob externalization for oversized tool outputs & binary artifacts.
export class BlobStore {
  readonly rootDir: string;
  readonly thresholdBytes: number;

  constructor(rootDir: string, thresholdBytes = DEFAULT_THRESHOLD_BYTES) {
    this.rootDir = rootDir;
    this.thresholdBytes = thresholdBytes;
  }

  maybeExternalize(
    value: unknown,
    contentType = "application/json",
  ): { stored: unknown; blobRef?: BlobRef } {
    if (value instanceof Uint8Array) {
      const ref = this.writeBuffer(value, contentType, `<binary ${value.byteLength} bytes>`);
      return { stored: { __blobRef: ref }, blobRef: ref };
    }
    const text = typeof value === "string" ? value : JSON.stringify(value);
    const buf = Buffer.from(text, "utf8");
    if (buf.byteLength <= this.thresholdBytes) {
      return { stored: value };
    }
    const preview =
      text.length <= PREVIEW_CHARS
        ? text
        : `${text.slice(0, PREVIEW_CHARS)}... [truncated, ${buf.byteLength} bytes total]`;
    const ref = this.writeBuffer(
      buf,
      typeof value === "string" ? "text/plain" : contentType,
      preview,
    );
    return { stored: { __blobRef: ref }, blobRef: ref };
  }

  readText(ref: BlobRef): string {
    return readFileSync(join(this.rootDir, ref.path), "utf8");
  }

  readBytes(ref: BlobRef): Buffer {
    return readFileSync(join(this.rootDir, ref.path));
  }

  private writeBuffer(buf: Uint8Array, contentType: string, preview: string): BlobRef {
    const sha256 = createHash("sha256").update(buf).digest("hex");
    const month = new Date().toISOString().slice(0, 7);
    const relPath = `${month}/${sha256}`;
    const absPath = join(this.rootDir, month, sha256);
    if (!existsSync(absPath)) {
      mkdirSync(join(this.rootDir, month), { recursive: true, mode: 0o700 });
      const tmpPath = `${absPath}.${process.pid}.${createId()}.tmp`;
      writeFileSync(tmpPath, buf);
      try {
        renameSync(tmpPath, absPath);
      } catch (err) {
        rmSync(tmpPath, { force: true });
        if (!existsSync(absPath)) throw err;
      }
    }
    return {
      blobId: `blob_${sha256.slice(0, 16)}`,
      path: relPath,
      sha256,
      sizeBytes: buf.byteLength,
      preview,
      contentType,
    };
  }
}
