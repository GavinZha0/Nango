import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const mockGetEnabledVoiceCredentialById = vi.fn();
const mockGetUserVoiceSettings = vi.fn();

vi.mock("@/lib/credentials/lookup", () => ({
  getEnabledVoiceCredentialById: (...args: unknown[]) =>
    mockGetEnabledVoiceCredentialById(...args),
}));

vi.mock("@/lib/voice/user-voice-settings", () => ({
  getUserVoiceSettings: (...args: unknown[]) =>
    mockGetUserVoiceSettings(...args),
}));

import { resolveTranscriptionService } from "@/lib/voice/transcription.server";
import { synthesizeSpeech } from "@/lib/voice/tts.server";

describe("voice anonymous placeholder auth handling", () => {
  const fetchSpy = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal("fetch", fetchSpy);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("omits x-api-key for SenseVoice when apiKey is an anonymous placeholder", async () => {
    mockGetUserVoiceSettings.mockResolvedValue({
      sttCredentialId: "cred-sv",
      sttLanguage: "zh",
      sttModel: null,
    });
    mockGetEnabledVoiceCredentialById.mockResolvedValue({
      id: "cred-sv",
      provider: "sensevoice",
      host: "http://sensevoice:8000",
      apiKey: "none",
    });
    fetchSpy.mockResolvedValue(
      new Response(JSON.stringify({ text: "hello" }), { status: 200 }),
    );

    const svc = await resolveTranscriptionService("user-1");
    expect(svc).not.toBeNull();
    const audioFile = new File([new Uint8Array([1, 2, 3])], "test.wav", {
      type: "audio/wav",
    });
    const text = await svc!.transcribeFile({ audioFile });

    expect(text).toBe("hello");
    const [, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
    expect(init.headers).toEqual({});
  });

  it("omits Authorization header for TTS when apiKey is an anonymous placeholder", async () => {
    mockGetUserVoiceSettings.mockResolvedValue({
      ttsCredentialId: "cred-tts",
      ttsVoice: "alloy",
      ttsModel: null,
    });
    mockGetEnabledVoiceCredentialById.mockResolvedValue({
      id: "cred-tts",
      provider: "kokoro",
      host: "http://localhost:8880/v1",
      apiKey: "empty",
    });
    fetchSpy.mockResolvedValue(new Response("audio-bytes", { status: 200 }));

    await synthesizeSpeech("hi", "user-1");

    const [, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
    expect(init.headers).toEqual({ "Content-Type": "application/json" });
  });
});
