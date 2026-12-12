//tools.js
// Defines the tools that Canvox can use to navigate Canvas, read pages, and answer questions from page content.

import { intents } from "./intent.js";

export const PAGES = {
	home: intents.OPEN_HOME,
	dashboard: intents.OPEN_DASHBOARD,
	courses: intents.OPEN_COURSES,
	assignments: intents.OPEN_ASSIGNMENTS,
	grades: intents.OPEN_GRADES,
	modules: intents.OPEN_MODULES,
	quizzes: intents.OPEN_QUIZZES,
	files: intents.OPEN_FILES,
	inbox: intents.OPEN_INBOX,
};

// Each tool: description + schema (what the model sees) and toStep (how it becomes a runPlan step).
export function createTools() {
	return {
		navigate: {
			description:
				"Open a main Canvas page. Use ONLY when the student asks to open, go to, or show a page. Do not use for questions.",
			parameters: {
				type: "object",
				properties: { page: { type: "string", enum: Object.keys(PAGES) } },
				required: ["page"],
			},
			toStep: ({ page }) => (PAGES[page] ? { intent: PAGES[page], slots: {} } : null),
		},

		read_page: {
			description: "Read the current page aloud to the student.",
			parameters: { type: "object", properties: {}, required: [] },
			toStep: () => ({ intent: intents.READ_PAGE, slots: {} }),
		},

		answer_from_page: {
			description:
				"Answer a question using the text of the page the student is on (grades, due dates, instructions, details). Use for any question.",
			parameters: {
				type: "object",
				properties: { question: { type: "string" } },
				required: ["question"],
			},
			toStep: ({ question }) => ({
				intent: intents.QA_GENERAL,
				slots: { utterance: String(question || "") },
			}),
		},

		read_attachment: {
			description:
				"Read aloud the Word (.docx) document attached to the current assignment. Use when the student mentions an attachment, attached file, or Word document.",
			parameters: { type: "object", properties: {} },
			toStep: () => ({ intent: intents.READ_ATTACHMENT, slots: {} }),
		},
	};
}
