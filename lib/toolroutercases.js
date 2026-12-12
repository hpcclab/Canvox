export const CASES = [
	{ say: "open grades", expect: [{ tool: "navigate", args: { page: "grades" } }] },
	{ say: "take me to my courses", expect: [{ tool: "navigate", args: { page: "courses" } }] },
	{ say: "go to the dashboard", expect: [{ tool: "navigate", args: { page: "dashboard" } }] },
	{ say: "what is my grade for this lab?", expect: [{ tool: "answer_from_page" }] }, // the bug we fixed
	{ say: "when is this due", expect: [{ tool: "answer_from_page" }] },
	{ say: "how are my grades looking", expect: [{ tool: "answer_from_page" }] },
	{ say: "read this page", expect: [{ tool: "read_page" }] },
    { say: "show me my grades", expect: [{ tool: "navigate", args: { page: "grades" } }] },
    { say: "can you pull up my assignments", expect: [{ tool: "navigate", args: { page: "assignments" } }] },
    { say: "i want to see my quizzes", expect: [{ tool: "navigate", args: { page: "quizzes" } }] },
    { say: "what is my professors office hours policy", expect: [{ tool: "answer_from_page" }] },
    { say: "is there a late penalty on this assignment", expect: [{ tool: "answer_from_page" }] },
    { say: "read me this page please", expect: [{ tool: "read_page" }] },
    {
        say: "go to modules and then files",
        expect: [
            { tool: "navigate", args: { page: "modules" } },
            { tool: "navigate", args: { page: "files" } },
        ],
    },
    {
        say: "open my inbox and then read this page",
        expect: [{ tool: "navigate", args: { page: "inbox" } }, { tool: "read_page" }],
    },
	{
		say: "open courses then grades",
		expect: [
			{ tool: "navigate", args: { page: "courses" } },
			{ tool: "navigate", args: { page: "grades" } },
		],
	},
];

function matches(actual, expected) {
	if (actual?.mode !== "steps" || actual.steps.length !== expected.length) return false;
	return expected.every((e, i) => {
		const a = actual.steps[i];
		if (a.tool !== e.tool) return false;
		return Object.entries(e.args || {}).every(([k, v]) => a.args?.[k] === v);
	});
}

export async function runCases(planToolCalls, tools, pageContext = {}) {
	const rows = [];
	for (const c of CASES) {
		const t0 = performance.now();
		const plan = await planToolCalls(c.say, pageContext, tools);
		rows.push({
			say: c.say,
			pass: matches(plan, c.expect),
			ms: Math.round(performance.now() - t0),
			got: JSON.stringify(plan),
		});
	}
	console.table(rows);
	console.log(`${rows.filter((r) => r.pass).length}/${rows.length} passed`);
	return rows;
}