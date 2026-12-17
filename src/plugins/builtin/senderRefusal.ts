/**
 * @file Recognize Herald refusing an email because of its From address, so an
 * email step can retry once from its fallback sender (see `fallbackFrom`).
 *
 * The Herald notification provider surfaces a refusal as `Herald responded
 * <status>: <message>`, without Herald's machine-readable `code`, so the
 * refusal is matched on the status plus Herald's messages for the two sender
 * codes (herald-api `lib/email/sendMessage` `unverified_domain`, and
 * `lib/email/fromAddress` `INVALID_FROM_MESSAGE` for `invalid_from`). Every
 * other failure, including other 422s such as a suppressed recipient, is not a
 * sender refusal
 */

/** Herald's message for `unverified_domain` */
const UNVERIFIED_DOMAIN_MESSAGE =
  "Sender domain is not a verified sending domain";

/** Herald's message for `invalid_from` */
const INVALID_FROM_MESSAGE = "The sender address isn't valid";

/**
 * Whether a send failure is Herald refusing the From address (its domain is not
 * verified for the sending tenant, or the address is malformed)
 */
export const isSenderRefusal = (error: unknown): boolean => {
  if (typeof error !== "string") return false;

  const match = /^Herald responded 422: (.*)$/s.exec(error.trim());
  const message = match?.[1] ?? "";

  return (
    message.startsWith(UNVERIFIED_DOMAIN_MESSAGE) ||
    message.startsWith(INVALID_FROM_MESSAGE)
  );
};

/**
 * The domain of a From value (`Name <a@b.com>` or `a@b.com`), lowercased, or
 * null when there is none
 */
export const senderDomain = (from: unknown): string | null => {
  if (typeof from !== "string") return null;

  const address = /<([^<>]*)>\s*$/.exec(from)?.[1] ?? from;
  const domain = address.trim().split("@").pop();

  return address.includes("@") && domain ? domain.toLowerCase() : null;
};
