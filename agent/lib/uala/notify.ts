/**
 * Sends a literal message to a user's private chat, straight through the Bot
 * API. A schedule can only reach a session through `send()`, which runs the
 * model and would withdraw an open approval; this touches no session, so it is
 * safe at any moment. The agent does not see these messages.
 *
 * Resolves once Telegram accepted the message. Errors never carry the URL,
 * which contains the bot token.
 */
export async function notifyTelegram(
  telegramUserId: string,
  text: string,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) {
    throw new Error("TELEGRAM_BOT_TOKEN no está configurado.");
  }
  let res: Response;
  try {
    res = await fetchImpl(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        chat_id: telegramUserId,
        text,
        // Notices can quote bank text, which anyone can write.
        link_preview_options: { is_disabled: true },
      }),
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    throw new Error("No se pudo contactar a Telegram.");
  }
  await res.body?.cancel();
  if (!res.ok) {
    throw new Error(`Telegram rechazó el aviso (HTTP ${res.status}).`);
  }
}
