import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { requestOpenRouter, promptOpenRouter, OpenRouterError } from "../lib/openrouter.js";
import { createPlanner } from "../src/model/geminiPlanner.js";
import { createAnswerer } from "../src/model/geminiAnswerer.js";

const originalFetch = globalThis.fetch;
afterEach(() => {
	globalThis.fetch = originalFetch;
	delete globalThis.chrome;
	delete globalThis.LanguageModel;
});

test("free requests use the expected endpoint and require schema support for planning", async () => {
	const schema = { type: "object" };
	globalThis.fetch = async (url, options) => {
		assert.equal(url, "https://openrouter.ai/api/v1/chat/completions");
		assert.equal(options.headers.Authorization, "Bearer test-key");
		const body = JSON.parse(options.body);
		assert.equal(body.model, "openrouter/free");
		assert.deepEqual(body.messages, [{ role: "system", content: "Plan" }, { role: "user", content: "Read" }]);
		assert.deepEqual(body.response_format.json_schema.schema, schema);
		assert.equal(body.provider.require_parameters, true);
		return Response.json({ choices: [{ message: { content: " {} " }, finish_reason: "stop" }] });
	};
	assert.deepEqual(await requestOpenRouter("test-key", { instructions: "Plan", input: "Read", schema }), { ok: true, text: "{}" });
});

test("rejects incomplete, empty, malformed, and in-band error responses", async () => {
	for (const payload of [
		{ choices: [{ message: { content: "partial" }, finish_reason: "length" }] },
		{ choices: [{ message: { content: "" }, finish_reason: "stop" }] },
		{ error: { code: 429 } },
		null,
	]) {
		globalThis.fetch = async () => Response.json(payload);
		assert.equal((await requestOpenRouter("test-key", {})).ok, false);
	}
	globalThis.fetch = async () => new Response("not JSON");
	assert.equal((await requestOpenRouter("test-key", {})).ok, false);
});

test("distinguishes invalid keys, credits, rate limits, and unavailable models", async () => {
	for (const [status, expected] of [[401, /rejected/], [402, /credits/], [429, /free request limit/], [404, /compatible free model/], [503, /busy/]]) {
		globalThis.fetch = async () => Response.json({}, { status });
		assert.match((await requestOpenRouter("test-key", {})).error, expected);
	}
});

test("bridge signals no key and propagates provider and extension errors", async () => {
	globalThis.chrome = { runtime: { sendMessage: async (message) => {
		assert.equal(message.type, "CONVOX_OPENROUTER_PROMPT");
		return { ok: true, text: null };
	} } };
	assert.equal(await promptOpenRouter("", ""), null);
	chrome.runtime.sendMessage = async () => ({ ok: false, error: "Rate limited" });
	await assert.rejects(promptOpenRouter("", ""), OpenRouterError);
	chrome.runtime.sendMessage = async () => { throw new Error("Disconnected"); };
	await assert.rejects(promptOpenRouter("", ""), /Reload this page/);
});

test("planner and answerer use remote output without initializing Gemini", async () => {
	const plan = { intent: "read", steps: [{ action: "read", target: "page", value: "" }], clarification: "" };
	globalThis.chrome = { runtime: { sendMessage: async ({ schema }) => ({ ok: true, text: schema ? JSON.stringify(plan) : "Submit a report." }) } };
	assert.deepEqual(await (await createPlanner()).plan("read this"), plan);
	assert.equal(await (await createAnswerer()).answer("What is required?", { text: "Submit a report." }), "Submit a report.");
});

test("planner uses Gemini with no key and switches to remote on the next request", async () => {
	let hasKey = false;
	let localCalls = 0;
	const plan = { intent: "read", steps: [{ action: "read", target: "page", value: "" }], clarification: "" };
	globalThis.chrome = { runtime: { sendMessage: async () => ({ ok: true, text: hasKey ? JSON.stringify(plan) : null }) } };
	globalThis.LanguageModel = {
		availability: async () => "available",
		create: async () => ({ prompt: async () => { localCalls++; return JSON.stringify(plan); } }),
	};
	const planner = await createPlanner();
	assert.deepEqual(await planner.plan("read this"), plan);
	hasKey = true;
	assert.deepEqual(await planner.plan("read this"), plan);
	assert.equal(localCalls, 1);
});
