import test from "node:test";
import assert from "node:assert/strict";
import {aiProvider, chatAnswer} from "../src/chat.mjs";
import {isAdminEmail, roleFor} from "../src/security.mjs";

// A school copy deploys before it has an AI key: KCIS AI must say so plainly, not fail with a provider error.
test("no AI key gives AI_NOT_CONFIGURED without calling any provider", async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = () => { throw new Error("must not call a provider"); };
  try {
    const env = {DB: {prepare: () => ({all: async () => ({results: []})})}};
    assert.equal(aiProvider(env), "none");
    await assert.rejects(chatAnswer(env, {message: "hello"}, "teacher"), (e) => e.code === "AI_NOT_CONFIGURED" && e.status === 503);
  } finally { globalThis.fetch = realFetch; }
});

test("provider follows the key that is set", () => {
  assert.equal(aiProvider({GEMINI_API_KEY: "x"}), "gemini");
  assert.equal(aiProvider({GEMINI_API_KEY: "x", OPENAI_API_KEY: "y"}), "openai");
});

test("admins come from ADMIN_EMAILS", () => {
  const env = {ADMIN_EMAILS: "it-admin@school.example, Second@School.example"};
  assert.equal(isAdminEmail("second@school.example", env), true);
  assert.equal(roleFor("it-admin@school.example", env), "admin");
  assert.equal(roleFor("kainnne@kcis.com.tw", env), "teacher");
  assert.equal(roleFor("anyone@kcis.com.tw", {ADMIN_EMAILS: ""}), "teacher");
});
