import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { DEFAULT_CHAT_ATTACHMENT_LIMITS } from "@/lib/chat/attachments";
import { transformBuiltinChatAttachments } from "@/lib/chat/attachments.server";
import {
  _clearSessionFilesForTest,
  cleanupExpiredSessionFiles,
  getSessionFileGrantForUser,
  linkDesktopSessionFile,
  resolveSessionFilePathsForUser,
  saveWebSessionFile,
  toSessionFileDto,
} from "@/lib/chat/session-files.server";
import { resolveAcrossRoots } from "@/lib/host-files/jail.server";
import { extractRunInputFromBody } from "@/lib/runner/extract-run-input";

describe("chat/session-files — dual-mode Web upload & Desktop zero-copy link", () => {
  let tmpDir: string;

  beforeEach(() => {
    _clearSessionFilesForTest();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nango-session-files-"));
  });

  afterEach(() => {
    _clearSessionFilesForTest();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("links a local file in Desktop mode, enforces user scoping, and blocks sensitive paths", async () => {
    const samplePdf = path.join(tmpDir, "quarterly-report.pdf");
    fs.writeFileSync(samplePdf, Buffer.from("%PDF-1.4 demo"));

    // Refused outside Desktop mode
    await expect(
      linkDesktopSessionFile({
        userId: "user-a",
        rawPath: samplePdf,
        maxBytes: 1024 * 1024,
        isDesktop: false,
      }),
    ).rejects.toThrow(/only available in Nango Desktop/);

    // Allowed in Desktop mode
    const grant = await linkDesktopSessionFile({
      userId: "user-a",
      rawPath: samplePdf,
      mimeType: "application/pdf",
      maxBytes: 1024 * 1024,
      isDesktop: true,
      desktopUserDataDir: path.join(tmpDir, "userdata"),
      appRootDir: path.join(tmpDir, "app"),
    });
    expect(grant.source).toBe("desktop-link");
    expect(grant.kind).toBe("document");
    expect(getSessionFileGrantForUser("user-a", grant.id)).not.toBeNull();
    expect(getSessionFileGrantForUser("user-b", grant.id)).toBeNull();

    // Sensitive file (.env) and <userData> files are blocked
    const envFile = path.join(tmpDir, ".env");
    fs.writeFileSync(envFile, "SECRET=1");
    await expect(
      linkDesktopSessionFile({
        userId: "user-a",
        rawPath: envFile,
        maxBytes: 1024 * 1024,
        isDesktop: true,
        desktopUserDataDir: path.join(tmpDir, "userdata"),
      }),
    ).rejects.toThrow(/protected/);

    const userDataDir = path.join(tmpDir, "userdata");
    fs.mkdirSync(userDataDir, { recursive: true });
    const insideUserData = path.join(userDataDir, "notes.txt");
    fs.writeFileSync(insideUserData, "internal");
    await expect(
      linkDesktopSessionFile({
        userId: "user-a",
        rawPath: insideUserData,
        maxBytes: 1024 * 1024,
        isDesktop: true,
        desktopUserDataDir: userDataDir,
      }),
    ).rejects.toThrow(/application data directory/);
  });

  it("uploads Web files into per-user isolated storage and cleans up on expiry", async () => {
    const uploadBase = path.join(tmpDir, "uploads");
    const grant = await saveWebSessionFile({
      userId: "user-web-1",
      filename: "server.log",
      bytes: Buffer.from("ERROR line 1\nOK line 2\n"),
      mimeType: "text/plain",
      maxBytes: 1024 * 1024,
      ttlMs: 1000,
      uploadBaseDir: uploadBase,
    });

    expect(grant.source).toBe("web-upload");
    expect(grant.kind).toBe("text");
    expect(fs.existsSync(grant.absPath)).toBe(true);

    // Other users cannot resolve or transform this grant
    expect(resolveSessionFilePathsForUser("user-web-2", [grant.id])).toEqual([]);
    expect(resolveSessionFilePathsForUser("user-web-1", [grant.id])).toEqual([
      grant.absPath,
    ]);

    const dto = toSessionFileDto(grant);
    const body = {
      messages: [
        {
          id: "m1",
          role: "user",
          content: [
            { type: "text", text: "Find errors" },
            {
              type: "document",
              source: { type: "url", value: dto.url, mimeType: dto.mimeType },
              metadata: { filename: dto.filename },
            },
          ],
        },
      ],
    };

    const peek = extractRunInputFromBody(body);
    expect(peek.sessionFileIds).toEqual([grant.id]);

    const transformed = transformBuiltinChatAttachments(
      body.messages,
      DEFAULT_CHAT_ATTACHMENT_LIMITS,
      { userId: "user-web-1" },
    );
    expect(transformed.changed).toBe(true);
    const parts = transformed.messages[0]?.content as Array<{ type: string; text?: string }>;
    expect(parts[1]?.type).toBe("text");
    expect(parts[1]?.text).toContain(grant.absPath);
    expect(parts[1]?.text).toContain("read_file");

    // Cross-user transform rejects with 400
    expect(() =>
      transformBuiltinChatAttachments(
        body.messages,
        DEFAULT_CHAT_ATTACHMENT_LIMITS,
        { userId: "user-web-2" },
      ),
    ).toThrow(/expired or is no longer accessible/);

    // Host-file jail allows exact read on granted session file, refuses write and sibling
    const readRes = await resolveAcrossRoots(grant.absPath, "read", {
      primaryRoot: null,
      extraRoots: [],
      sessionFiles: [grant.absPath],
      desktopUserDataDir: null,
    });
    expect(readRes.ok).toBe(true);

    const writeRes = await resolveAcrossRoots(grant.absPath, "write", {
      primaryRoot: null,
      extraRoots: [],
      sessionFiles: [grant.absPath],
      desktopUserDataDir: null,
    });
    expect(writeRes.ok).toBe(false);
    if (!writeRes.ok) {
      expect(writeRes.error).toBe("READ_ONLY_MOUNT");
    }

    // Expired cleanup removes both grant and uploaded file on disk
    const removed = await cleanupExpiredSessionFiles(grant.expiresAt + 1);
    expect(removed).toBe(1);
    expect(fs.existsSync(grant.absPath)).toBe(false);
  });
});
