import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildTelegramOrderCaption,
  sendTelegramOrderNotification,
} from "@/lib/notifications/telegram";

describe("Telegram order notifications", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    delete process.env.TELEGRAM_BOT_TOKEN;
    delete process.env.TELEGRAM_CHAT_ID;
    delete process.env.TELEGRAM_ADMIN_CHAT_ID;
  });

  it("includes customer, deposit, quantity, color, and product image details", async () => {
    process.env.TELEGRAM_BOT_TOKEN = "test-token";
    process.env.TELEGRAM_CHAT_ID = "-100123";
    process.env.NEXT_PUBLIC_SUPABASE_URL = "https://project.supabase.co";
    const fetchMock = vi.fn().mockResolvedValue(new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await sendTelegramOrderNotification({
      reference: "123456",
      customerName: "Ahmed",
      customerPhone: "777123456",
      depositAmount: 15000,
      paymentCurrency: "OLD_YER",
      items: [
        {
          name: "Game Controller",
          quantity: 2,
          colorName: "Red",
          imagePath: "products/controller.webp",
        },
      ],
    });

    expect(result).toEqual({ ok: true });
    expect(fetchMock).toHaveBeenCalledOnce();
    const [url, options] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://api.telegram.org/bottest-token/sendPhoto");
    const payload = JSON.parse(String(options.body));
    expect(payload.chat_id).toBe("-100123");
    expect(payload.photo).toBe(
      "https://project.supabase.co/storage/v1/object/public/product-images/products/controller.webp",
    );
    expect(payload.caption).toContain("Ahmed");
    expect(payload.caption).toContain("15,000");
    expect(payload.caption).toContain("ر.ي قديم");
    expect(payload.caption).toContain("الكمية: 2");
    expect(payload.caption).toContain("اللون: Red");
    expect(payload.reply_markup.inline_keyboard[0][0]).toEqual({
      text: "Contact via WhatsApp",
      url: "https://wa.me/967777123456",
    });
  });

  it("builds a caption and falls back to a text message when no image exists", () => {
    const caption = buildTelegramOrderCaption({
      reference: "654321",
      customerName: "Fatima",
      customerPhone: "771234567",
      depositAmount: 3000,
      paymentCurrency: "NEW_YER",
      items: [{ name: "Bracket", quantity: 1, colorName: null, imagePath: null }],
    });

    expect(caption).toContain("Fatima");
    expect(caption).toContain("3,000");
    expect(caption).toContain("ر.ي جديد");
    expect(caption).toContain("الكمية: 1");
    expect(caption).toContain("اللون: غير محدد");
  });

  it("does not call Telegram when configuration is missing", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const result = await sendTelegramOrderNotification({
      reference: "111111",
      customerName: "Test",
      customerPhone: "777123456",
      depositAmount: 1000,
      paymentCurrency: "OLD_YER",
      items: [],
    });

    expect(result.ok).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
