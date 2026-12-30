// Shared browser file encoding, binary detection, and folder upload preparation helpers.

export interface PreparedUploadFile {
  path: string;
  content: string;
  encoding: "utf8" | "base64";
}

export function arrayBufferToBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary);
}

export async function fileToBase64(file: File): Promise<string> {
  return arrayBufferToBase64(await file.arrayBuffer());
}

export function isBinaryBuffer(buf: ArrayBuffer): boolean {
  const bytes = new Uint8Array(buf, 0, Math.min(buf.byteLength, 8192));
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] === 0) return true;
  }
  return false;
}

export async function prepareFolderFiles(
  fileList: FileList,
  opts?: { maxFileBytes?: number },
): Promise<PreparedUploadFile[]> {
  const maxFileBytes = opts?.maxFileBytes ?? 2 * 1024 * 1024;
  const prepared: PreparedUploadFile[] = [];
  for (const file of Array.from(fileList)) {
    const rel = (
      (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name
    ).replace(/\\/g, "/");
    if (
      rel.includes("/.git/") ||
      rel.includes("/node_modules/") ||
      rel.includes("/__pycache__/") ||
      rel.endsWith("/.DS_Store") ||
      file.size > maxFileBytes
    ) {
      continue;
    }
    const buf = await file.arrayBuffer();
    if (isBinaryBuffer(buf)) {
      prepared.push({ path: rel, content: arrayBufferToBase64(buf), encoding: "base64" });
    } else {
      prepared.push({ path: rel, content: new TextDecoder().decode(buf), encoding: "utf8" });
    }
  }
  return prepared;
}
