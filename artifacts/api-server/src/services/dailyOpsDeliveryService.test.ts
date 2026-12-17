import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@workspace/db", () => ({
  db: {
    select: () => ({
      from: () => ({
        where: () => ({
          limit: async () => [],
        }),
      }),
    }),
  },
}));

import {
  defaultTransportSender,
  maskSecret,
  resolveDailyOpsCredentials,
} from "./dailyOpsDeliveryService";

describe("Daily Ops credential resolution and transport sender", () => {
  const originalEnv = { ...process.env };
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    delete process.env.TELEGRAM_BOT_TOKEN;
    delete process.env.WHATSAPP_ACCESS_TOKEN;
    delete process.env.WHATSAPP_PHONE_NUMBER_ID;
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it("masks secrets cleanly without exposing raw tokens", () => {
    expect(maskSecret(null)).toBeNull();
    expect(maskSecret("   ")).toBeNull();
    expect(maskSecret("short")).toBe("••••");
    expect(maskSecret("123456789:ABCDEFGHIJKLMNOP")).toBe("1234••••MNOP");
  });

  it("resolves Telegram and WhatsApp credentials from DB settings first, then env vars", () => {
    expect(resolveDailyOpsCredentials(null)).toEqual({
      telegramBotToken: null,
      telegramSource: null,
      whatsappAccessToken: null,
      whatsappPhoneNumberId: null,
      whatsappSource: null,
    });

    process.env.TELEGRAM_BOT_TOKEN = "env-tg-token";
    process.env.WHATSAPP_ACCESS_TOKEN = "env-wa-token";
    process.env.WHATSAPP_PHONE_NUMBER_ID = "12345";

    expect(resolveDailyOpsCredentials(null)).toEqual({
      telegramBotToken: "env-tg-token",
      telegramSource: "env",
      whatsappAccessToken: "env-wa-token",
      whatsappPhoneNumberId: "12345",
      whatsappSource: "env",
    });

    expect(
      resolveDailyOpsCredentials({
        telegramBotToken: "db-tg-token",
        whatsappAccessToken: "db-wa-token",
        whatsappPhoneNumberId: "99999",
      })
    ).toEqual({
      telegramBotToken: "db-tg-token",
      telegramSource: "database",
      whatsappAccessToken: "db-wa-token",
      whatsappPhoneNumberId: "99999",
      whatsappSource: "database",
    });
  });

  it("returns a clear error when TELEGRAM_BOT_TOKEN is missing everywhere", async () => {
    const res = await defaultTransportSender({
      channel: "TELEGRAM",
      destination: "-1001234567890",
      text: "Daily update",
      reportingDate: "2026-12-17",
    });
    expect(res.ok).toBe(false);
    expect(res.retryable).toBe(false);
    expect(res.error).toContain("TELEGRAM_BOT_TOKEN is not configured on server");
  });

  it("sends Telegram message using passed DB/env token", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ ok: true, result: { message_id: 42 } }),
    });
    globalThis.fetch = fetchMock as any;

    const res = await defaultTransportSender({
      channel: "TELEGRAM",
      destination: "-1001234567890",
      text: "Daily update",
      reportingDate: "2026-12-17",
      telegramBotToken: "123456:TEST_TOKEN",
    });

    expect(res).toEqual({ ok: true, providerMessageId: "42" });
    expect(fetchMock).toHaveBeenCalledWith(
      "https://api.telegram.org/bot123456:TEST_TOKEN/sendMessage",
      expect.objectContaining({ method: "POST" })
    );
  });
});

