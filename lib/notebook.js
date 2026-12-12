// lib/notebook.js
// Voice support for Canvas's Notebook (highlight text on course Pages, mark it
// Important or Unclear, add a private note).
//
// How it talks to Canvas:
// - Creating / editing notes uses the same GraphQL mutations Canvas's own
//   Notebook UI sends (createStudyNote / updateStudyNote) to /api/graphql on the
//   student's own Canvas site, with the student's session and Canvas's CSRF token.
//   Nothing is sent anywhere else.
// - Reading notes uses the Notebook tray on the page (Canvas renders each note
//   card with an aria-label like "note, Unclear, <text>, 7:32 PM").
//
// highlightData format (verified against Canvas's own requests):
//   selectedText        exact marked text
//   textPosition        { start, end } character offsets, counted with textContent
//                       from the page content root (.show-content.user_content)
//   range               { startContainer, startOffset, endContainer, endOffset }
//                       element paths like "/p[1]/span[1]" relative to the same root,
//                       offsets counted inside those elements
//   pageLastModifiedAt  the page's updated_at (ENV.NOTEBOOK_OBJECT_UPDATED_AT)
//
// Canvas UI label -> stored reaction:  "Important" -> "Important", "Unclear" -> "Confusing".
// This GraphQL API is internal to Canvas (not in its public API docs) and could change;
// every call checks for errors and reports failure instead of failing silently.

export const REACTIONS = { important: "Important", unclear: "Confusing" };

const ROOT_SELECTORS = [
	'.show-content.user_content[data-resource-type="wiki_page.body"]',
	".show-content.user_content",
];

// ---------------------------------------------------------------------------
// Command parsing (pure: no DOM; used by actions.js and the tests)
// ---------------------------------------------------------------------------
const ORDINALS = {
	first: 1,
	second: 2,
	third: 3,
	fourth: 4,
	fifth: 5,
	sixth: 6,
	seventh: 7,
	eighth: 8,
	ninth: 9,
	tenth: 10,
};

function reactionFrom(word) {
	return /^important$/i.test(word) ? REACTIONS.important : REACTIONS.unclear;
}

// Returns { kind, ... } or null.
//   mark   { reaction }            "mark that as important", "flag this as unclear"
//   open   {}                      "open my notebook"
//   close  {}                      "close the notebook"
//   read   { filter }              "read my notes", "read my unclear notes"
//   goto   { index }               "go to note 2"
export function parseNotebookCommand(text) {
	const u = String(text || "")
		.toLowerCase()
		.replace(/[.,!?¿¡]/g, " ")
		.replace(/\s+/g, " ")
		.trim();
	if (!u) return null;

	let m = u.match(
		/\b(?:mark|flag|highlight|label)\b(?:\s+(?:that|this|it|the section|this section|that section))?\s+(?:as\s+)?(important|unclear|confusing)\b/,
	);
	if (m) return { kind: "mark", reaction: reactionFrom(m[1]) };

	if (/\b(?:close|hide)\b.*\bnotebook\b/.test(u)) return { kind: "close" };

	m = u.match(
		/\b(?:go to|jump to|open|take me to)\s+(?:the\s+)?note\s+(?:number\s+)?(\d{1,2}|first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth)\b/,
	);
	if (m) return { kind: "goto", index: /^\d+$/.test(m[1]) ? Number(m[1]) : ORDINALS[m[1]] };
	m = u.match(
		/\b(?:go to|jump to|open|take me to)\s+(?:the\s+)?(first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth)\s+note\b/,
	);
	if (m) return { kind: "goto", index: ORDINALS[m[1]] };

	m = u.match(
		/\b(?:read|list|tell me|what are)\b.*?\b(?:my\s+)?(?:(important|unclear|confusing)\s+)?(?:notes|notebook)\b/,
	);
	if (m) return { kind: "read", filter: m[1] ? reactionFrom(m[1]) : null };

	if (/\b(?:open|show|show me)\s+(?:my\s+|the\s+)?(?:notebook|notes)\b/.test(u)) return { kind: "open" };

	return null;
}

// Answers to "Do you want to add a note?" that mean "no" (English and Spanish).
export function isSkipNoteReply(text) {
	const u = String(text || "")
		.toLowerCase()
		.normalize("NFD")
		.replace(/[\u0300-\u036f]/g, "")
		.replace(/[.,!?¿¡]/g, "")
		.trim();
	return /^(?:no|nope|nah|skip|cancel|no thanks|no thank you|no note|none|nothing|no gracias|ninguna|nada|cancelar|omitir|sin nota)$/.test(
		u,
	);
}

// "note, Unclear, Click on the menu button…, 7:32 PM" -> { type, text, time }
export function parseNoteCardLabel(label) {
	const s = String(label || "").trim();
	const m = s.match(/^note,\s*([^,]+),\s*([\s\S]*),\s*([^,]+)$/i);
	if (!m) return { type: "", text: s, time: "" };
	return { type: m[1].trim(), text: m[2].trim(), time: m[3].trim() };
}

// ---------------------------------------------------------------------------
// Page context
// ---------------------------------------------------------------------------
function envValue(doc, key) {
	const re = new RegExp(`"${key}":("([^"]*)"|true|false|null)`);
	for (const s of Array.from(doc.scripts || [])) {
		if (s.src) continue;
		const m = (s.textContent || "").match(re);
		if (m) return m[2] !== undefined ? m[2] : m[1] === "true" ? true : m[1] === "false" ? false : null;
	}
	return undefined;
}

export function getContentRoot(doc = document) {
	for (const sel of ROOT_SELECTORS) {
		const el = doc.querySelector(sel);
		if (el) return el;
	}
	return null;
}

// Everything createStudyNote needs about the current page, or { ok:false, reason }.
export function getNotebookContext(doc = document, loc = window.location) {
	const root = getContentRoot(doc);
	const objectType = envValue(doc, "NOTEBOOK_OBJECT_TYPE");
	const objectId = envValue(doc, "NOTEBOOK_OBJECT_ID") || root?.getAttribute("data-resource-id") || null;
	const updatedAt = envValue(doc, "NOTEBOOK_OBJECT_UPDATED_AT") || null;
	const readOnly = envValue(doc, "NOTEBOOK_READ_ONLY") === true;
	const courseId =
		envValue(doc, "COURSE_ID") || (String(loc.pathname || "").match(/\/courses\/(\d+)/) || [])[1] || null;

	if (!root || !objectId || !courseId) return { ok: false, reason: "not_a_page" };
	if (readOnly) return { ok: false, reason: "read_only" };
	return {
		ok: true,
		root,
		courseId: String(courseId),
		objectId: String(objectId),
		objectType: objectType || "WikiPage",
		updatedAt,
	};
}

// ---------------------------------------------------------------------------
// highlightData
// ---------------------------------------------------------------------------
function elementPath(el, root) {
	const parts = [];
	let cur = el;
	while (cur && cur !== root) {
		const tag = cur.tagName.toLowerCase();
		let i = 1;
		for (let s = cur.previousElementSibling; s; s = s.previousElementSibling) {
			if (s.tagName.toLowerCase() === tag) i++;
		}
		parts.unshift(`${tag}[${i}]`);
		cur = cur.parentElement;
	}
	return cur === root ? "/" + parts.join("/") : null;
}

function charsBefore(container, node, offset, doc) {
	const r = doc.createRange();
	r.setStart(container, 0);
	r.setEnd(node, offset);
	return r.toString().length;
}

function elementOf(node) {
	return node.nodeType === 1 ? node : node.parentElement;
}

export function buildHighlightData(range, root, pageLastModifiedAt, doc = document) {
	const selectedText = range.toString();
	const start = charsBefore(root, range.startContainer, range.startOffset, doc);

	const startEl = elementOf(range.startContainer);
	const endEl = elementOf(range.endContainer);
	const startContainer = elementPath(startEl, root);
	const endContainer = elementPath(endEl, root);
	if (!startContainer || !endContainer) return null;

	return {
		selectedText,
		textPosition: { start, end: start + selectedText.length },
		range: {
			startContainer,
			startOffset: charsBefore(startEl, range.startContainer, range.startOffset, doc),
			endContainer,
			endOffset: charsBefore(endEl, range.endContainer, range.endOffset, doc),
		},
		pageLastModifiedAt: pageLastModifiedAt || null,
	};
}

// A Range covering the text of elements first..last, trimmed of leading and
// trailing whitespace (like a careful mouse selection). Null if no text.
export function rangeForElements(first, last, root, doc = document) {
	if (!first || !root.contains(first)) return null;
	if (!last || !root.contains(last)) last = first;

	const outer = doc.createRange();
	outer.setStartBefore(first);
	outer.setEndAfter(last);

	const walker = doc.createTreeWalker(root, 4 /* NodeFilter.SHOW_TEXT */);
	const nodes = [];
	for (let n = walker.nextNode(); n; n = walker.nextNode()) {
		if (outer.intersectsNode(n) && /\S/.test(n.nodeValue || "")) nodes.push(n);
	}
	if (!nodes.length) return null;

	const a = nodes[0];
	const z = nodes[nodes.length - 1];
	const r = doc.createRange();
	r.setStart(a, a.nodeValue.search(/\S/));
	r.setEnd(z, z.nodeValue.replace(/\s+$/, "").length);
	return r;
}

// ---------------------------------------------------------------------------
// Canvas GraphQL
// ---------------------------------------------------------------------------
const NOTE_FIELDS = `
  fragment NotebookStudyNoteFields on StudyNote {
    _id
    courseId
    userText
    reactions
    highlightData
    learningObjectId
    learningObjectName
    learningObjectType
    userId
    updatedAt
    visible
  }
`;
const LIMIT_FIELDS = `
  fragment NotebookStudyNoteLimitFields on StudyNoteLimit {
    limit
    remaining
    usedPercentage
  }
`;

const CREATE_MUTATION = `
  mutation NotebookCreateStudyNote(
    $courseId: ID!
    $learningObjectId: String!
    $learningObjectType: LearningObjectType!
    $userText: String
    $reactions: [String!]
    $highlightData: JSON
  ) {
    createStudyNote(input: {
      courseId: $courseId
      learningObjectId: $learningObjectId
      learningObjectType: $learningObjectType
      userText: $userText
      reactions: $reactions
      highlightData: $highlightData
    }) {
      studyNote { ...NotebookStudyNoteFields }
      courseLimit { ...NotebookStudyNoteLimitFields }
      learningObjectLimit { ...NotebookStudyNoteLimitFields }
      errors { attribute message }
    }
  }
  ${NOTE_FIELDS}
  ${LIMIT_FIELDS}
`;

const UPDATE_MUTATION = `
  mutation NotebookUpdateStudyNote(
    $id: ID!
    $userText: String
    $reactions: [String!]
    $highlightData: JSON
  ) {
    updateStudyNote(input: {
      id: $id
      userText: $userText
      reactions: $reactions
      highlightData: $highlightData
    }) {
      studyNote { ...NotebookStudyNoteFields }
      errors { attribute message }
    }
  }
  ${NOTE_FIELDS}
`;

function csrfToken(doc = document) {
	const m = String(doc.cookie || "").match(/(?:^|;\s*)_csrf_token=([^;]+)/);
	return m ? decodeURIComponent(m[1]) : "";
}

async function gql(query, variables) {
	const res = await fetch(new URL("/api/graphql", window.location.origin).toString(), {
		method: "POST",
		credentials: "same-origin",
		headers: {
			"Content-Type": "application/json",
			Accept: "application/json",
			"X-CSRF-Token": csrfToken(),
		},
		body: JSON.stringify({ query, variables }),
	});
	if (!res.ok) throw new Error(`Canvas GraphQL failed (${res.status})`);
	const json = await res.json();
	if (json?.errors?.length) throw new Error(json.errors.map((e) => e.message).join("; "));
	return json?.data || {};
}

// Returns { ok, id, note, remaining, error }
export async function createStudyNote({ context, reaction, highlightData, userText = "" }) {
	try {
		const data = await gql(CREATE_MUTATION, {
			courseId: context.courseId,
			learningObjectId: context.objectId,
			learningObjectType: context.objectType,
			userText,
			reactions: [reaction],
			highlightData,
		});
		const out = data.createStudyNote || {};
		if (out.errors?.length) return { ok: false, error: out.errors.map((e) => e.message).join("; ") };
		const note = out.studyNote;
		if (!note?._id) return { ok: false, error: "No note returned" };
		const remaining = Math.min(out.learningObjectLimit?.remaining ?? Infinity, out.courseLimit?.remaining ?? Infinity);
		return { ok: true, id: String(note._id), note, remaining };
	} catch (e) {
		return { ok: false, error: String(e?.message || e) };
	}
}

export async function updateStudyNote({ id, userText, reactions, highlightData }) {
	try {
		const data = await gql(UPDATE_MUTATION, { id, userText, reactions, highlightData });
		const out = data.updateStudyNote || {};
		if (out.errors?.length) return { ok: false, error: out.errors.map((e) => e.message).join("; ") };
		return { ok: !!out.studyNote?._id, note: out.studyNote };
	} catch (e) {
		return { ok: false, error: String(e?.message || e) };
	}
}

// ---------------------------------------------------------------------------
// Notebook tray (reading notes)
// ---------------------------------------------------------------------------
const delay = (ms) => new Promise((r) => setTimeout(r, ms));

function isShown(el) {
	if (!el) return false;
	const r = el.getBoundingClientRect?.();
	return !r || (r.width > 0 && r.height > 0);
}

function notebookButton(doc = document) {
	const all = Array.from(doc.querySelectorAll('button[data-testid="notebook-button"]'));
	return all.find(isShown) || all[0] || null;
}

function trayPanel(doc = document) {
	return doc.querySelector('[data-testid="notebook-panel"]');
}

export function hasNotebook(doc = document) {
	return !!notebookButton(doc);
}

export async function openNotebookTray(doc = document) {
	if (trayPanel(doc)) return true;
	const btn = notebookButton(doc);
	if (!btn) return false;
	btn.click();
	for (let i = 0; i < 20; i++) {
		await delay(150);
		if (trayPanel(doc)) return true;
	}
	return false;
}

export async function closeNotebookTray(doc = document) {
	const close = doc.querySelector('[data-testid="notebook-close-button"] button');
	if (close) {
		close.click();
		await delay(200);
		return true;
	}
	return false;
}

const CARD_SELECTOR = '[data-testid^="note-card-"][role="group"]';

// [{ index, id, type, text, time, userText }]
export function readNoteCards(doc = document) {
	const cards = Array.from(doc.querySelectorAll(CARD_SELECTOR));
	return cards.map((card, i) => {
		const id = (card.getAttribute("data-testid") || "").replace(/^note-card-/, "");
		const { type, text, time } = parseNoteCardLabel(card.getAttribute("aria-label"));
		const area = card.querySelector(`[data-testid="note-card-${id}-note-area"]`);
		// The note area also holds the "Edit note" button; read only the note's own text.
		const copy = area?.cloneNode(true);
		copy?.querySelectorAll("button").forEach((b) => b.remove());
		let userText = (copy?.textContent || "").replace(/\s+/g, " ").trim();
		if (/^add note \(optional\)$/i.test(userText)) userText = "";
		return { index: i + 1, id, type, text, time, userText };
	});
}

// Canvas opens the tray first and loads the note cards a moment later.
// Waits until cards appear and their number stops changing, or until timeout.
export async function waitForNoteCards(doc = document, { timeout = 5000, settle = 500 } = {}) {
	const started = Date.now();
	let last = -1;
	let since = 0;
	while (Date.now() - started < timeout) {
		const n = doc.querySelectorAll(CARD_SELECTOR).length;
		if (n !== last) {
			last = n;
			since = Date.now();
		} else if (n > 0 && Date.now() - since >= settle) {
			return n;
		}
		await delay(200);
	}
	return doc.querySelectorAll(CARD_SELECTOR).length;
}

// Highlights Canvas drew on the page: [{ id, type, text }]. Used when the tray
// has no cards (still loading, or not available).
export function readPageHighlights(doc = document) {
	const out = [];
	const seen = new Set();
	for (const marker of Array.from(doc.querySelectorAll(".highlight-marker-start[data-highlight-id]"))) {
		const id = marker.getAttribute("data-highlight-id");
		if (!id || seen.has(id)) continue;
		seen.add(id);
		const m = String(marker.getAttribute("aria-label") || "").match(/\((important|unclear|confusing)\)/i);
		const type = m ? (/important/i.test(m[1]) ? "Important" : "Unclear") : "";
		const text = Array.from(doc.querySelectorAll(`.highlight-content[data-highlight-id="${id}"]`))
			.map((el) => el.textContent || "")
			.join(" ")
			.replace(/\s+/g, " ")
			.trim();
		out.push({ id, type, text, time: "", userText: "" });
	}
	return out;
}

// All notes for this page, in one list: the tray's cards (after they load), else
// the highlights on the page, plus notes Convox created that Canvas hasn't shown
// yet (Canvas only adds new ones after the page reloads).
// recent: [{ id, type, text, userText }]
export async function loadNotes({ recent = [] } = {}, doc = document) {
	const opened = await openNotebookTray(doc);
	let notes = [];
	let source = "none";
	if (opened) {
		await waitForNoteCards(doc);
		notes = readNoteCards(doc);
		if (notes.length) source = "tray";
	}
	if (!notes.length) {
		notes = readPageHighlights(doc);
		if (notes.length) source = "page";
	}
	const ids = new Set(notes.map((n) => String(n.id)));
	for (const r of recent) {
		if (!r || ids.has(String(r.id))) continue;
		notes.push({ id: String(r.id), type: r.type || "", text: r.text || "", time: "", userText: r.userText || "" });
		if (source === "none") source = "recent";
	}
	notes.forEach((n, i) => (n.index = i + 1));
	return { opened, notes, source };
}

// Moves to note n's highlight on the page (numbering as in loadNotes).
export async function goToNote(n, { recent = [] } = {}, doc = document) {
	const { notes } = await loadNotes({ recent }, doc);
	const note = notes[n - 1];
	if (!note) return { ok: false, count: notes.length };
	await closeNotebookTray(doc);
	const marker = doc.querySelector(`.highlight-marker-start[data-highlight-id="${note.id}"]`);
	const target = marker || doc.querySelector(`.highlight-content[data-highlight-id="${note.id}"]`);
	if (!target) return { ok: false, count: notes.length, note, notOnPage: true };
	target.scrollIntoView?.({ block: "center" });
	target.focus?.();
	return { ok: true, note };
}
