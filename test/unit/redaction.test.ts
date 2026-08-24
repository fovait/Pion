import assert from "node:assert/strict";
import test from "node:test";
import {
  createSecretRedactor,
  REDACTED_SECRET,
} from "../../src/security/redaction.ts";

test("SecretRedactor replaces configured secrets without mutating input", () => {
  const redactor = createSecretRedactor(["short", "unit-test-secret"]);
  const source = "unit-test-secret appears twice: unit-test-secret; unknown stays";

  assert.equal(
    redactor(source),
    `${REDACTED_SECRET} appears twice: ${REDACTED_SECRET}; unknown stays`,
  );
  assert.equal(source, "unit-test-secret appears twice: unit-test-secret; unknown stays");
});

test("SecretRedactor does not claim to isolate unknown secrets or empty values", () => {
  const redactor = createSecretRedactor(["known-secret", "", undefined]);

  assert.equal(redactor("known-secret opaque-value"), `${REDACTED_SECRET} opaque-value`);
  assert.equal(redactor(""), "");
});
