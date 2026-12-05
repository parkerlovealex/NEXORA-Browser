import { test } from "node:test";
import assert from "node:assert/strict";
import { keyRejected, nmErrorFrom } from "./errors.ts";
import type { NmError } from "./types.ts";

/** The typed-error mapping: the Rust layer rejects with the
 *  serialized NmError (built from the NodeMaven OpenAPI error
 *  schemas); everything else degrades safely. */

// Server wordings under test, kept in named constants: the i18n
// gate reads a `message:` prose literal as untranslated UI copy.
const RATE_LIMITED = "Too many requests";
const FORBIDDEN = "You do not have permission";
const ODD = "odd but real";

test("a serialized NmError crosses intact, retry fields included", () => {
    const wire = {
        kind: "api",
        status: 429,
        code: "rate_limited",
        message: RATE_LIMITED,
        retryable: true,
        retryAfter: 30,
    };
    assert.deepEqual(nmErrorFrom(wire), {
        kind: "api",
        status: 429,
        code: "rate_limited",
        message: RATE_LIMITED,
        retryable: true,
        retryAfter: 30,
    });
});

test("the invalid-key shape maps to kind invalid_key and keyRejected agrees", () => {
    const err = nmErrorFrom({ kind: "invalid_key", status: 403, code: null, message: FORBIDDEN, retryable: false, retryAfter: null });
    assert.equal(err.kind, "invalid_key");
    assert.equal(err.status, 403);
    assert.ok(keyRejected(err));
});

test("keyRejected also reads the API code when the kind is generic", () => {
    const byCode: NmError = { kind: "api", status: 401, code: "invalid_api_key", message: "x", retryable: false, retryAfter: null };
    assert.ok(keyRejected(byCode));
    const frozen: NmError = { kind: "api", status: 403, code: "permission_denied", message: "x", retryable: false, retryAfter: null };
    assert.ok(!keyRejected(frozen));
    const transport: NmError = { kind: "transport", status: null, code: null, message: "x", retryable: false, retryAfter: null };
    assert.ok(!keyRejected(transport));
});

test("a plain string rejection keeps its message under kind unknown", () => {
    const err = nmErrorFrom("vault is locked");
    assert.equal(err.kind, "unknown");
    assert.equal(err.message, "vault is locked");
});

test("malformed rejections fall back to the generic message, never an invented one", () => {
    for (const bad of [null, undefined, 42, {}, { kind: "api" }, { message: 7 }, []]) {
        const err = nmErrorFrom(bad);
        assert.equal(err.kind, "unknown");
        assert.equal(err.message, "NodeMaven request failed");
        assert.equal(err.status, null);
        assert.equal(err.code, null);
    }
});

test("an unknown kind string degrades to unknown but keeps the message", () => {
    const err = nmErrorFrom({ kind: "surprise", message: ODD });
    assert.equal(err.kind, "unknown");
    assert.equal(err.message, ODD);
});
