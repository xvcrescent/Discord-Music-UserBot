
function describeError(error: unknown): string {
  if (error instanceof Error) {
    const message = error.message?.trim();
    if (message && message !== "[object Object]") return message;
    const cause = (error as Error & { cause?: unknown }).cause;
    if (cause && cause !== error) return describeError(cause);
    return error.name || "Error";
  }
  if (typeof error === "string") return error;
  if (error && typeof error === "object") {
    const record = error as Record<string, unknown>;
    for (const key of ["message", "reason", "error", "code"]) {
      const value = record[key];
      if (typeof value === "string" && value.trim()) return value;
      if (typeof value === "number") return String(value);
    }
    try {
      const json = JSON.stringify(error);
      if (json && json !== "{}" && json !== "[object Object]") return json;
    } catch {
      // circular
    }
  }
  return String(error);
}

/** Spotify Soloist API keys start with spak_. Hide any that show up, configured or not. */
const SOLOIST_KEY = /spak_[A-Za-z0-9_-]{8,}/g;

export function redactSecrets(input: string, secrets: readonly string[]): string {
  let text = input;
  for (const secret of secrets) {
    if (secret.length < 6) continue;
    text = text.split(secret).join("[redacted]");
  }
  return text.replace(SOLOIST_KEY, "[redacted]");
}

export function publicError(error: unknown, secrets: readonly string[]): string {
  let text = redactSecrets(describeError(error), secrets);
  text = text.replace(/\s+/g, " ").trim();
  if (!text) return "Unknown error";
  if (text.length > 300) return `${text.slice(0, 300)}…`;
  return text;
}

export function chunkMessage(text: string, limit = 1900): string[] {
  if (text.length <= limit) return [text];
  const parts: string[] = [];
  for (let index = 0; index < text.length; index += limit) {
    parts.push(text.slice(index, index + limit));
  }
  return parts;
}
