export type ProviderErrorCategory =
  | "auth"
  | "bad_request"
  | "retryable_http"
  | "timeout"
  | "network"
  | "dimension_mismatch"
  | "invalid_response";

export function classifyHttpStatus(status: number): ProviderErrorCategory {
  if (status === 401 || status === 403) return "auth";
  if (status === 400) return "bad_request";
  if (status === 408 || status === 429 || status >= 500) return "retryable_http";
  return "bad_request";
}

export function isRetryableCategory(category: ProviderErrorCategory): boolean {
  return (
    category === "retryable_http" ||
    category === "timeout" ||
    category === "network"
  );
}

export function isAbortOrTimeoutError(err: unknown): boolean {
  if (typeof err !== "object" || err === null) return false;
  const name = "name" in err ? String((err as { name?: unknown }).name) : "";
  return name === "AbortError" || name === "TimeoutError";
}

export function truncateErrorBody(text: string, max = 300): string {
  const cleaned = text.replace(/\s+/g, " ").trim();
  return cleaned.length > max ? `${cleaned.slice(0, max)}...[truncated]` : cleaned;
}
