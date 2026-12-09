export const OPENROUTER_KEY_STORAGE = "convox_openrouter_api_key";

export class OpenRouterError extends Error {}

// Called only by the service worker; content scripts never receive the key.
export async function requestOpenRouter(key, { instructions, input, schema }) {
	const body = {
		model: "openrouter/free",
		messages: [
			{ role: "system", content: instructions },
			{ role: "user", content: input },
		],
		max_tokens: 2048,
		stream: false,
	};
	if (schema) {
		body.response_format = { type: "json_schema", json_schema: { name: "canvas_plan", strict: true, schema } };
		body.provider = { require_parameters: true };
	}
	const response = await fetch("https://openrouter.ai/api/v1/chat/completions", {
		method: "POST",
		headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json", "X-Title": "Canvox" },
		body: JSON.stringify(body),
		signal: AbortSignal.timeout(25000),
	});
	const data = await response.json().catch(() => null);
	if (!response.ok || data?.error) {
		const status = response.ok ? Number(data.error.code) : response.status;
		const errors = {
			401: "OpenRouter rejected the API key. Update it in Canvox settings.",
			402: "OpenRouter reports insufficient credits. Check your account and key limits.",
			403: "OpenRouter denied this request. Check your key permissions and privacy settings.",
			404: "No compatible free model is available. Check OpenRouter privacy settings or try again later.",
			429: "OpenRouter's free request limit was reached or a provider is busy. Try again later or check your OpenRouter limits.",
			503: "OpenRouter's free models are busy. Try again later.",
		};
		return { ok: false, error: errors[status] || "OpenRouter could not complete the request. Try again later." };
	}
	const choice = data?.choices?.[0];
	const text = typeof choice?.message?.content === "string" ? choice.message.content.trim() : "";
	if (!text || choice.finish_reason !== "stop") {
		return { ok: false, error: "OpenRouter did not return a complete answer. Try again." };
	}
	return { ok: true, text };
}

// The service worker owns the key and fetch. A null response means no key is configured.
export async function promptOpenRouter(instructions, input, schema) {
	let result;
	try {
		result = await chrome.runtime.sendMessage({ type: "CONVOX_OPENROUTER_PROMPT", instructions, input, schema });
	} catch {
		throw new OpenRouterError("Could not reach the Canvox extension. Reload this page and try again.");
	}
	if (!result?.ok) throw new OpenRouterError(result?.error || "Could not reach OpenRouter. Try again.");
	return result.text;
}
