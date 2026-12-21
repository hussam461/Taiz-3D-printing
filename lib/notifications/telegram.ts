import { currencyLabel, formatIntegerWestern } from "@/lib/formatting/money";
import { whatsappNumber } from "@/lib/formatting/whatsapp";
import { publicMediaUrl } from "@/lib/storage/public-url";
import type { PaymentCurrency } from "@/types/domain";

export type TelegramOrderItem = {
  name: string;
  quantity: number;
  colorName?: string | null;
  imagePath?: string | null;
};

export type TelegramOrderNotification = {
  reference: string;
  customerName: string;
  customerPhone: string;
  depositAmount: number;
  paymentCurrency: PaymentCurrency;
  items: TelegramOrderItem[];
};

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

export function buildTelegramOrderCaption(order: TelegramOrderNotification): string {
  const deposit = `${formatIntegerWestern(order.depositAmount)} ${currencyLabel(order.paymentCurrency)}`;
  const productLines = order.items.map((item) => {
    const color = item.colorName?.trim() || "غير محدد";
    return `• ${escapeHtml(item.name)} — الكمية: ${item.quantity} — اللون: ${escapeHtml(color)}`;
  });

  return [
    "<b>طلب جديد</b>",
    "",
    `<b>رقم الطلب:</b> ${escapeHtml(order.reference)}`,
    `<b>اسم العميل:</b> ${escapeHtml(order.customerName)}`,
    `<b>العربون:</b> ${escapeHtml(deposit)}`,
    "",
    "<b>المنتجات:</b>",
    ...productLines,
  ].join("\n");
}

export async function sendTelegramOrderNotification(
  order: TelegramOrderNotification,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const token = process.env.TELEGRAM_BOT_TOKEN?.trim();
  const chatId =
    process.env.TELEGRAM_CHAT_ID?.trim() ||
    process.env.TELEGRAM_ADMIN_CHAT_ID?.trim();

  if (!token || !chatId) {
    return { ok: false, reason: "Telegram is not configured" };
  }

  const phone = whatsappNumber(order.customerPhone);
  const replyMarkup = phone
    ? {
        inline_keyboard: [
          [
            {
              text: "Contact via WhatsApp",
              url: `https://wa.me/${phone}`,
            },
          ],
        ],
      }
    : undefined;

  const firstImagePath = order.items.find((item) => item.imagePath)?.imagePath ?? null;
  const imageUrl = publicMediaUrl(firstImagePath);
  const caption = buildTelegramOrderCaption(order);
  const payload: Record<string, unknown> = {
    chat_id: chatId,
    ...(imageUrl ? { photo: imageUrl, caption } : { text: caption }),
    parse_mode: "HTML",
    ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
  };
  const method = imageUrl ? "sendPhoto" : "sendMessage";

  try {
    const response = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
    if (!response.ok) {
      const responseText = await response.text().catch(() => "");
      return {
        ok: false,
        reason: `Telegram API returned ${response.status}${responseText ? `: ${responseText.slice(0, 500)}` : ""}`,
      };
    }
    return { ok: true };
  } catch (error) {
    return {
      ok: false,
      reason: error instanceof Error ? error.message : "Telegram request failed",
    };
  }
}
