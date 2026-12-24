/**
 * fetch for the Telegram channel that turns link previews off everywhere.
 *
 * Telegram fetches the URLs in a bot's messages to build the preview, with no
 * tap from the user. The sandbox has no network, so a link written by an
 * injected prompt would otherwise be a way to send ledger data out. Done here,
 * under every message the channel sends, approval cards included.
 */
export function withoutLinkPreviews(fetchImpl: typeof fetch): typeof fetch {
  return async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (
      !/\/(?:sendMessage|editMessageText)$/i.test(url) ||
      typeof init?.body !== "string"
    ) {
      return await fetchImpl(input, init);
    }
    const body = JSON.stringify({
      ...JSON.parse(init.body),
      link_preview_options: { is_disabled: true },
    });
    return await fetchImpl(input, { ...init, body });
  };
}
