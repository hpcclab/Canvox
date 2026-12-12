// lib/docxReader.js
// Reads the text of Word (.docx) attachments on Canvas pages, entirely in the browser.
//
// No dependencies: a .docx is a ZIP file, so we locate "word/document.xml" in the ZIP's central
// directory, inflate it with the built-in DecompressionStream, and pull the text out with DOMParser.
//
// Parts you can test without Canvas:   extractDocxText(), splitIntoChunks()
// Parts that talk to Canvas (UNTESTED against a live Canvas site, see notes inline):
//                                      findFileLinks(), getFileInfo(), downloadFile(),
//                                      listDocxAttachments(), readDocxAttachment()

const DOCX_MIME = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

// Word's main XML namespace (transitional) and the "strict" variant some files use.
const W_NAMESPACES = new Set([
	"http://schemas.openxmlformats.org/wordprocessingml/2006/main",
	"http://purl.oclc.org/ooxml/wordprocessingml/main",
]);

const MAX_DOCX_BYTES = 15 * 1024 * 1024; // refuse to download anything bigger than this
const MAX_XML_BYTES = 30 * 1024 * 1024; // refuse to inflate document.xml past this (zip-bomb guard)
const MAX_LINKS_TO_CHECK = 15; // cap Canvas API calls on pages with lots of file links

// -----------------------------------------------------------------------------
// ZIP reading
// -----------------------------------------------------------------------------

// The "end of central directory" record is at the end of the file (followed by an optional comment).
function findEndOfCentralDirectory(view) {
	const lowest = Math.max(0, view.byteLength - 22 - 65535);
	for (let i = view.byteLength - 22; i >= lowest; i--) {
		if (view.getUint32(i, true) === 0x06054b50) return i;
	}
	return -1;
}

async function inflateRaw(bytes, maxBytes) {
	const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
	const reader = stream.getReader();
	const chunks = [];
	let total = 0;

	for (;;) {
		let result;
		try {
			result = await reader.read();
		} catch {
			throw new Error("damaged"); // corrupt compressed data: the browser's own error has no useful message
		}
		const { done, value } = result;
		if (done) break;
		total += value.byteLength;
		if (total > maxBytes) {
			await reader.cancel();
			throw new Error("That document is too large for me to read.");
		}
		chunks.push(value);
	}

	const out = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		out.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return out;
}

// Returns the bytes of one file inside the ZIP, or null if it isn't there.
// Sizes come from the central directory, so files written with "data descriptors" work too.
async function readZipEntry(arrayBuffer, wantedName, maxBytes) {
	const bytes = new Uint8Array(arrayBuffer);
	const view = new DataView(arrayBuffer);

	const eocd = findEndOfCentralDirectory(view);
	if (eocd < 0) throw new Error("not-a-zip");

	const entryCount = view.getUint16(eocd + 10, true);
	let p = view.getUint32(eocd + 16, true); // offset of the central directory
	const decoder = new TextDecoder();

	for (let n = 0; n < entryCount; n++) {
		if (p + 46 > view.byteLength || view.getUint32(p, true) !== 0x02014b50) break;

		const method = view.getUint16(p + 10, true);
		const compressedSize = view.getUint32(p + 20, true);
		const nameLength = view.getUint16(p + 28, true);
		const extraLength = view.getUint16(p + 30, true);
		const commentLength = view.getUint16(p + 32, true);
		const localOffset = view.getUint32(p + 42, true);
		const name = decoder.decode(bytes.subarray(p + 46, p + 46 + nameLength));

		if (name === wantedName) {
			if (localOffset + 30 > view.byteLength || view.getUint32(localOffset, true) !== 0x04034b50) {
				throw new Error("not-a-zip");
			}
			const localNameLength = view.getUint16(localOffset + 26, true);
			const localExtraLength = view.getUint16(localOffset + 28, true);
			const start = localOffset + 30 + localNameLength + localExtraLength;
			const data = bytes.subarray(start, start + compressedSize);

			if (method === 0) return data; // stored, no compression
			if (method === 8) return inflateRaw(data, maxBytes); // deflate
			throw new Error("not-a-zip");
		}

		p += 46 + nameLength + extraLength + commentLength;
	}
	return null;
}

// -----------------------------------------------------------------------------
// Word XML -> plain text
// -----------------------------------------------------------------------------

const isElement = (node) => node.nodeType === 1;
const isWord = (node) => isElement(node) && W_NAMESPACES.has(node.namespaceURI);

// Text of one paragraph. Handles runs, tabs, line breaks, hyperlinks, text boxes and content controls.
function paragraphText(paragraph) {
	let out = "";

	const walk = (node) => {
		for (const child of node.childNodes) {
			if (!isElement(child)) continue;

			// Word writes text boxes twice (Choice + Fallback); only read one copy.
			if (child.localName === "Fallback") continue;

			if (!isWord(child)) {
				walk(child);
				continue;
			}

			switch (child.localName) {
				case "t":
					out += child.textContent;
					break;
				case "tab":
					out += "\t";
					break;
				case "br":
				case "cr":
					out += "\n";
					break;
				case "delText": // text deleted under tracked changes: skip
				case "instrText": // field codes: skip
					break;
				default:
					walk(child);
			}
		}
	};

	walk(paragraph);
	return out;
}

// Lines of text for a container (body, table cell, content control), in document order.
function blockLines(container) {
	const lines = [];

	for (const child of container.childNodes) {
		if (!isWord(child)) continue;

		switch (child.localName) {
			case "p":
				lines.push(paragraphText(child));
				break;

			case "tbl":
				for (const row of child.childNodes) {
					if (!isWord(row) || row.localName !== "tr") continue;
					const cells = [];
					for (const cell of row.childNodes) {
						if (isWord(cell) && cell.localName === "tc") cells.push(blockLines(cell).join(" ").trim());
					}
					lines.push(cells.join(" | "));
				}
				break;

			case "sdt": // block-level content control
				for (const inner of child.childNodes) {
					if (isWord(inner) && inner.localName === "sdtContent") lines.push(...blockLines(inner));
				}
				break;
		}
	}
	return lines;
}

function textFromDocumentXml(xml) {
	const doc = new DOMParser().parseFromString(xml, "application/xml");
	if (doc.getElementsByTagName("parsererror").length) {
		throw new Error("I couldn't make sense of the inside of that document.");
	}

	const body = Array.from(doc.documentElement.childNodes).find((n) => isElement(n) && n.localName === "body");
	if (!body) return "";

	return blockLines(body)
		.map((line) => line.replace(/[ \t]+$/gm, ""))
		.join("\n")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
}

// Extracts the readable text of a .docx. Accepts an ArrayBuffer or Uint8Array.
// Throws an Error whose message is safe to speak to the student.
export async function extractDocxText(data) {
	const buffer =
		data instanceof Uint8Array ? data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) : data;

	let xmlBytes;
	try {
		xmlBytes = await readZipEntry(buffer, "word/document.xml", MAX_XML_BYTES);
	} catch (e) {
		if (e?.message === "not-a-zip") xmlBytes = null;
		else if (e?.message === "damaged") throw new Error("I couldn't open that file. It seems to be damaged.");
		else throw e;
	}

	if (!xmlBytes) {
		throw new Error(
			"I couldn't open that file as a Word document. It may be password protected, an older .doc file, or not a Word file.",
		);
	}

	return textFromDocumentXml(new TextDecoder("utf-8").decode(xmlBytes));
}

// -----------------------------------------------------------------------------
// Splitting text for reading aloud / for the on-device model
// -----------------------------------------------------------------------------

// Paragraph- and sentence-aligned pieces of roughly maxChars. A single sentence longer than
// maxChars stays in one piece.
export function splitIntoChunks(text, maxChars = 700) {
	const chunks = [];
	let current = "";

	const flush = () => {
		if (current.trim()) chunks.push(current.trim());
		current = "";
	};

	for (const raw of String(text || "").split(/\n+/)) {
		const paragraph = raw.trim();
		if (!paragraph) continue;

		if (paragraph.length > maxChars) {
			flush();
			const sentences = paragraph.match(/[^.!?]+[.!?]+["')\]]*\s*|[^.!?]+$/g) || [paragraph];
			for (const sentence of sentences) {
				if (current && (current + sentence).length > maxChars) flush();
				current += sentence;
			}
			flush();
		} else {
			if (current && (current + "\n" + paragraph).length > maxChars) flush();
			current += (current ? "\n" : "") + paragraph;
		}
	}
	flush();
	return chunks;
}

// -----------------------------------------------------------------------------
// Canvas helpers (run in the content script on a Canvas page).
// UNTESTED against a live Canvas site. Things to verify there:
//   1. /api/v1/files/:id answers with the signed-in student's session cookie.
//   2. The signed download URL it returns can be fetched from the content script (CORS). If that
//      fails, move downloadFile() into the extension's service worker, which can fetch hosts listed
//      in manifest "host_permissions" without CORS, and send the bytes back with a message.
// -----------------------------------------------------------------------------

// Canvas file links look like /courses/123/files/456?wrap=1 or /courses/123/files/456/download?download_frd=1
const FILE_HREF = /\/files\/(\d+)/;

// Links on the page that point at Canvas files, in page order, without duplicates.
export function findFileLinks(root = document) {
	const seen = new Set();
	const links = [];

	for (const a of root.querySelectorAll("a[href]")) {
		const match = FILE_HREF.exec(a.getAttribute("href") || "");
		if (!match || seen.has(match[1])) continue;
		seen.add(match[1]);
		links.push({ id: match[1], label: (a.textContent || a.getAttribute("title") || "").trim(), href: a.href });
	}
	return links;
}

export async function getFileInfo(id, { signal } = {}) {
	const res = await fetch(`/api/v1/files/${id}`, {
		credentials: "include",
		headers: { Accept: "application/json" },
		signal,
	});
	if (!res.ok) {
		throw new Error(
			res.status === 401 || res.status === 403
				? "Canvas won't let me open that file. It may be locked."
				: "I couldn't get that file from Canvas.",
		);
	}

	// Canvas can prefix JSON with "while(1);" as a security measure; strip it if present.
	const info = JSON.parse((await res.text()).replace(/^while\(1\);/, ""));

	return {
		id: String(id),
		name: info.display_name || info.filename || "",
		contentType: info["content-type"] || "",
		size: Number(info.size) || 0,
		url: info.url || "",
	};
}

export async function downloadFile(url, { maxBytes = MAX_DOCX_BYTES, signal } = {}) {
	// Signed download links usually point at a different host and don't need cookies.
	const sameOrigin = new URL(url, location.href).origin === location.origin;
	const res = await fetch(url, { credentials: sameOrigin ? "include" : "omit", signal });
	if (!res.ok) throw new Error("I couldn't download that file.");

	const declared = Number(res.headers.get("content-length") || 0);
	if (declared > maxBytes) throw new Error("That file is too large for me to read.");

	const buffer = await res.arrayBuffer();
	if (buffer.byteLength > maxBytes) throw new Error("That file is too large for me to read.");
	return buffer;
}

const isDocx = ({ name, contentType }) => /\.docx$/i.test(name) || contentType === DOCX_MIME;

// Word attachments linked from the current page: [{ id, name, size, url }], in page order.
export async function listDocxAttachments(root = document) {
	const links = findFileLinks(root).slice(0, MAX_LINKS_TO_CHECK);
	const infos = await Promise.all(
		links.map((link) =>
			getFileInfo(link.id).catch((e) => {
				console.warn("[Canvox] Couldn't check file", link.id, e);
				return null;
			}),
		),
	);
	return infos.filter((info) => info && isDocx(info));
}

// Downloads one attachment from listDocxAttachments() and returns { name, text }.
export async function readDocxAttachment(info) {
	const buffer = await downloadFile(info.url);
	const text = await extractDocxText(buffer);
	return { name: info.name, text };
}
