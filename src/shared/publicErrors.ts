import { ApiError } from "./apiError";

export type UnavailableReason = "gone" | "busy" | "offline";

/**
 * Why a shared page (quote, form, booking link) couldn't load. Only the server saying "not
 * found" means the link is dead; a dropped connection or an outage on our side is worth a
 * retry, and telling a customer their link expired when it hasn't loses the deal.
 */
export function unavailableReason(error: unknown): UnavailableReason {
  if (error instanceof ApiError) {
    if (error.status === 404 || error.status === 410) return "gone";
    if (error.status === 429) return "busy";
    if (error.status < 500) return "gone";
  }
  return "offline";
}

/** Retry only failures that might go away on their own. */
export const publicRetry = (count: number, error: unknown) => unavailableReason(error) === "offline" && count < 2;
