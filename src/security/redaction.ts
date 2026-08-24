/** The stable replacement used at known-secret boundaries. */
export const REDACTED_SECRET = "[REDACTED]";

/**
 * A side-effect-free redaction function for secrets that the process knows.
 *
 * This intentionally makes no claim about unknown secrets. Callers should
 * still treat tool output and session data as sensitive after applying it.
 */
export type SecretRedactor = (text: string) => string;

export function createSecretRedactor(secret: string | undefined): SecretRedactor;
export function createSecretRedactor(
  secrets: readonly (string | undefined)[],
): SecretRedactor;
export function createSecretRedactor(
  input: string | undefined | readonly (string | undefined)[],
): SecretRedactor {
  const candidates = typeof input === "string" || input === undefined
    ? [input]
    : input;
  const secrets = [...new Set(
    candidates.filter((secret): secret is string => secret !== undefined && secret.length > 0),
  )].sort((left, right) => right.length - left.length);

  return (text: string): string => {
    let redacted = text;
    for (const secret of secrets) {
      redacted = redacted.split(secret).join(REDACTED_SECRET);
    }
    return redacted;
  };
}
