// lib/toolRouter.js
// One model call per fresh command -> validated list of tool calls (or a clarification).
// Uses Chrome's Prompt API with a JSON-schema responseConstraint so output is always parseable.
// A base session (system prompt + examples) is built once, then cloned for each command.

const MAX_STEPS = 5;

const OPTIONS = {
	expectedInputs: [{ type: "text", languages: ["en"] }],
	expectedOutputs: [{ type: "text", languages: ["en"] }],
};

export function buildSchema(tools) {
	return {
		type: "object",
		properties: {
			mode: { type: "string", enum: ["steps", "clarify"] },
			steps: {
				type: "array",
				maxItems: MAX_STEPS,
				items: {
					type: "object",
					properties: {
						tool: { type: "string", enum: Object.keys(tools) }, // enum blocks invented tool names
						args: { type: "object" },
					},
					required: ["tool", "args"],
				},
			},
			clarification: { type: "string" },
		},
		required: ["mode"],
	};
}

function describeTools(tools) {
	return Object.entries(tools)
		.map(([name, t]) => {
			const props = t.parameters?.properties || {};
			const args =
				Object.entries(props)
					.map(([k, v]) => (v.enum ? `${k} (one of: ${v.enum.join(", ")})` : k))
					.join(", ") || "none";
			return `- ${name}: ${t.description} Arguments: ${args}`;
		})
		.join("\n");
}

const EXAMPLES = `Examples:
Student: open grades
{"mode":"steps","steps":[{"tool":"navigate","args":{"page":"grades"}}]}
Student: what is my grade for this lab?
{"mode":"steps","steps":[{"tool":"answer_from_page","args":{"question":"What is my grade for this lab?"}}]}
Student: open courses then grades
{"mode":"steps","steps":[{"tool":"navigate","args":{"page":"courses"}},{"tool":"navigate","args":{"page":"grades"}}]}
Student: read this page
{"mode":"steps","steps":[{"tool":"read_page","args":{}}]}
Student: do the thing
{"mode":"clarify","clarification":"What would you like me to do?"}`;

export function buildSystemPrompt(tools) {
	return `You are the command router for Canvox, a voice assistant for Canvas (an LMS). Convert what the student said into tool calls.
Rules:
- Use navigate ONLY if the student asks to open or go to a page. Questions about content go to answer_from_page.
- If the student uses "then", "and then", or "and" to combine requests, return one step for each request, in order.
- If the request is unclear, return mode "clarify" with one short question.
- Never invent tools or arguments.

Tools:
${describeTools(tools)}

${EXAMPLES}`;
}

// Reject anything the registry can't safely run. Returns a clean plan or null.
export function validatePlan(plan, tools) {
	if (!plan || typeof plan !== "object") return null;

	if (plan.mode === "clarify") {
		return plan.clarification ? { mode: "clarify", clarification: String(plan.clarification) } : null;
	}
	if (plan.mode !== "steps" || !Array.isArray(plan.steps) || !plan.steps.length) return null;

	const steps = [];
	for (const s of plan.steps.slice(0, MAX_STEPS)) {
		const tool = tools[s?.tool];
		if (!tool) return null;
		const args = s.args && typeof s.args === "object" ? s.args : {};
		const props = tool.parameters?.properties || {};

		for (const key of tool.parameters?.required || []) {
			if (args[key] == null || args[key] === "") return null;
		}
		for (const [k, v] of Object.entries(args)) {
			if (props[k]?.enum && !props[k].enum.includes(v)) return null;
		}
		steps.push({ tool: s.tool, args });
	}
	return { mode: "steps", steps };
}

// Convert validated tool calls into Canvox's existing runPlan format.
export function convertToolPlanToSteps(plan, tools) {
    if (!plan || plan.mode !== "steps" || !Array.isArray(plan.steps)) {
        return null;
    }

    const steps = [];

    for (const item of plan.steps) {
        const tool = tools[item.tool];

        if (!tool || typeof tool.toStep !== "function") {
            console.warn("[Canvox] Invalid tool:", item.tool);
            return null;
        }

        const step = tool.toStep(item.args || {});

        if (!step?.intent) {
            console.warn("[Canvox] Could not convert tool:", item.tool);
            return null;
        }

        steps.push(step);
    }

    return steps.length ? steps : null;
}

// --- Base session cache ------------------------------------------------------
// Building a session processes the whole system prompt, which is slow. Do it once,
// then clone it for each command. The key changes if the tool list changes.

let basePromise = null;
let baseKey = "";

async function getBaseSession(tools) {
	const key = Object.keys(tools).join(",");

	if (basePromise && baseKey !== key) {
		resetRouterSession();
	}

	if (!basePromise) {
		baseKey = key;
		basePromise = LanguageModel.create({
			...OPTIONS,
			initialPrompts: [{ role: "system", content: buildSystemPrompt(tools) }],
		}).catch((e) => {
			basePromise = null; // allow a retry on the next command
			throw e;
		});
	}
	return basePromise;
}

// Call if you change the prompt or tools at runtime, or want to free memory.
export function resetRouterSession() {
	const old = basePromise;
	basePromise = null;
	baseKey = "";
	old?.then((s) => s.destroy?.()).catch(() => {});
}

// --- Main entry point --------------------------------------------------------

// pageContext: e.g. { title: document.title, path: location.pathname, headings: [...] }
// Returns a validated plan, or null on any failure (caller falls back to the regex detector).
export async function planToolCalls(utterance, pageContext, tools, { onThinking } = {}) {
	if (typeof LanguageModel === "undefined") return null;

	let session;
	try {
		const availability = await LanguageModel.availability(OPTIONS);
		if (availability !== "available") {
			console.warn(`[Canvox] Tool router skipped: Gemini Nano is ${availability}`);
			return null;
		}

		const t0 = performance.now();
		onThinking?.(); // the model will be used, so let the caller say "one moment"
		const base = await getBaseSession(tools);
		const t1 = performance.now();
		session = await base.clone();
		const t2 = performance.now();

		const raw = await session.prompt(JSON.stringify({ utterance, page: pageContext }), {
			responseConstraint: buildSchema(tools),
		});
		const t3 = performance.now();

		console.log(
			`[Canvox] Router timing: base ${Math.round(t1 - t0)}ms, clone ${Math.round(t2 - t1)}ms, prompt ${Math.round(t3 - t2)}ms`,
		);

		return validatePlan(JSON.parse(raw), tools);
	} catch (e) {
		console.warn("[Canvox] Tool router failed:", e);
		return null;
	} finally {
		session?.destroy?.(); // destroys the clone only; the base session stays cached
	}
}