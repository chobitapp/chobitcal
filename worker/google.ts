import { syncUntil, type Entry } from "../src/sync.ts";
export type Secrets = {
	GOOGLE_CLIENT_ID: string;
	GOOGLE_CLIENT_SECRET: string;
	TOKEN_KEY: string;
	ADMIN_EMAIL: string;
	APP_ORIGIN: string;
};
const enc = new TextEncoder();
const decode = (str: string) =>
	Uint8Array.from(atob(str), (c) => c.charCodeAt(0));
const encode = (buf: Uint8Array) => btoa(String.fromCharCode(...buf));
export const nonce = () =>
	encode(crypto.getRandomValues(new Uint8Array(32)))
		.replaceAll("+", "-")
		.replaceAll("/", "_")
		.replaceAll("=", "");
export async function digest(value: string) {
	return encode(
		new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(value))),
	)
		.replaceAll("+", "-")
		.replaceAll("/", "_")
		.replaceAll("=", "");
}
async function aes(secret: string) {
	const key = decode(secret);
	if (key.length !== 32) throw Error("key");
	return crypto.subtle.importKey("raw", key, "AES-GCM", false, [
		"encrypt",
		"decrypt",
	]);
}
export async function seal(secret: string, context: string, value: string) {
	const iv = crypto.getRandomValues(new Uint8Array(12));
	const data = await crypto.subtle.encrypt(
		{ name: "AES-GCM", iv, additionalData: enc.encode(context) },
		await aes(secret),
		enc.encode(value),
	);
	return encode(iv) + "." + encode(new Uint8Array(data));
}
export async function unseal(secret: string, context: string, value: string) {
	const [iv, cipher] = value.split(".");
	return new TextDecoder().decode(
		await crypto.subtle.decrypt(
			{ name: "AES-GCM", iv: decode(iv), additionalData: enc.encode(context) },
			await aes(secret),
			decode(cipher),
		),
	);
}
export const scope =
	"https://www.googleapis.com/auth/calendar.events.owned.readonly";
export const callback = (env: Secrets) =>
	env.APP_ORIGIN + "/api/oauth/callback";
export class GoogleFailure extends Error {}
async function google<T>(url: string, options: RequestInit): Promise<T> {
	const response = await fetch(url, {
		...options,
		redirect: "manual",
		signal: AbortSignal.timeout(15000),
	});
	if (!response.ok) {
		const body = (await response.json().catch(() => null)) as {
			error?: string;
		} | null;
		const reason = body?.error;
		throw new GoogleFailure(
			response.status +
				"-" +
				(reason &&
				[
					"invalid_grant",
					"invalid_client",
					"invalid_request",
					"unauthorized_client",
				].includes(reason)
					? reason
					: "unknown"),
		);
	}
	return response.json() as Promise<T>;
}
export async function token(env: Secrets, params: Record<string, string>) {
	const result = await google<{
		access_token: string;
		refresh_token?: string;
		scope?: string;
	}>("https://oauth2.googleapis.com/token", {
		method: "POST",
		headers: { "Content-Type": "application/x-www-form-urlencoded" },
		body: new URLSearchParams({
			...params,
			client_id: env.GOOGLE_CLIENT_ID,
			client_secret: env.GOOGLE_CLIENT_SECRET,
		}).toString(),
	});
	if (!result.access_token) throw Error("token");
	return result;
}
const auth = (access: string) => ({
	headers: { Authorization: "Bearer " + access },
});
export async function identity(access: string) {
	const user = await google<{
		sub: string;
		email: string;
		email_verified: boolean;
	}>("https://openidconnect.googleapis.com/v1/userinfo", auth(access));
	if (!user.sub || !user.email || user.email_verified !== true)
		throw Error("identity");
	return user;
}
export const writeScope =
	"https://www.googleapis.com/auth/calendar.events.owned";
export type EventItem = {
	etag?: string;
	visibility?: string;
	reminders?: { useDefault: boolean; overrides?: unknown[] };
	recurringEventId?: string;
	attendeesOmitted?: boolean;
	id: string;
	start?: { dateTime?: string; date?: string };
	end?: { dateTime?: string };
	status: string;
	transparency?: string;
	attendees?: { self?: boolean; responseStatus?: string }[];
	extendedProperties?: {
		private?: { chobitcal?: string; chobitcalTitleHash?: string };
	};
};
export async function readEntries(
	access: string,
	calendar: string,
	now: number,
	observed = new Map<string, EventItem>(),
) {
	const entries: Entry[] = [];
	const url = new URL(
		"https://www.googleapis.com/calendar/v3/calendars/primary/events",
	);
	url.search = new URLSearchParams({
		timeMin: new Date(now).toISOString(),
		timeMax: new Date(syncUntil(now)).toISOString(),
		singleEvents: "true",
		maxResults: "2500",
		maxAttendees: "1",
		fields:
			"nextPageToken,items(id,etag,visibility,reminders,recurringEventId,attendeesOmitted,start(date,dateTime),end(dateTime),status,transparency,attendees(self,responseStatus),extendedProperties/private)",
	}).toString();
	const pages = new Set<string>();
	while (true) {
		const page = await google<{ items: EventItem[]; nextPageToken?: string }>(
			url.href,
			auth(access),
		);
		for (const e of page.items) {
			if (e.status === "cancelled") continue;
			observed.set(e.id, e);
			if (e.start?.date) continue;
			const start = Date.parse(e.start?.dateTime ?? ""),
				end = Date.parse(e.end?.dateTime ?? "");
			if (!e.id || !Number.isFinite(start) || !(end > start))
				throw Error("invalid event");
			entries.push({
				calendar,
				id: e.id,
				start,
				end,
				declined: e.attendees?.some(
					(a) => a.self && a.responseStatus === "declined",
				),
				free: e.transparency === "transparent",
				generated: !!e.extendedProperties?.private?.chobitcal,
			});
		}
		if (!page.nextPageToken) return entries;
		if (pages.has(page.nextPageToken)) throw Error("pagination");
		pages.add(page.nextPageToken);
		url.searchParams.set("pageToken", page.nextPageToken);
	}
}

const endpoint =
	"https://www.googleapis.com/calendar/v3/calendars/primary/events";
export async function lookupMany(access: string, ids: string[]) {
	const found = new Map<string, EventItem>();
	for (let start = 0; start < ids.length; start += 50) {
		const group = ids.slice(start, start + 50);
		const results = await sendParts(
			access,
			group.map((id) => ({
				method: "GET",
				path:
					eventsPath +
					"/" +
					encodeURIComponent(id) +
					"?fields=id,etag,status,start,end,visibility,transparency,reminders,recurringEventId,attendeesOmitted,attendees(self),extendedProperties/private",
			})),
		);
		for (const [i, { status, body }] of results.entries()) {
			if (status === 404 || status === 410) continue;
			if (status !== 200) throw new GoogleFailure(status + "-lookup");
			const item = JSON.parse(body) as EventItem;
			if (item.id !== group[i]) throw Error("lookup mismatch");
			if (item.status !== "cancelled") found.set(item.id, item);
		}
	}
	return found;
}

export type Write = {
	method: "POST" | "PATCH" | "DELETE";
	remote: string;
	marker: string;
	start: number;
	end: number;
	etag?: string;
};

type Part = {
	method: string;
	path: string;
	headers?: Record<string, string>;
	body?: string;
};
type Result = { status: number; body: string };
const calendar = "https://www.googleapis.com";
const eventsPath = new URL(endpoint).pathname;

// Google returns one application/http response per part, in request order.
// Never interpret the outer 200 as confirmation of individual operations.
async function sendParts(access: string, parts: Part[]): Promise<Result[]> {
	const common = {
		...auth(access),
		redirect: "manual" as const,
		signal: AbortSignal.timeout(15000),
	};
	if (parts.length === 1) {
		const p = parts[0];
		const res = await fetch(calendar + p.path, {
			...common,
			headers: { ...common.headers, ...p.headers },
			method: p.method === "GET" ? undefined : p.method,
			body: p.body,
		});
		return [{ status: res.status, body: await res.text() }];
	}
	const boundary = "batch_" + nonce();
	const body =
		parts
			.map((p, i) => {
				const lines = [
					"--" + boundary,
					"Content-Type: application/http",
					"Content-ID: <item-" + i + ">",
					"",
					p.method + " " + p.path + " HTTP/1.1",
				];
				for (const [name, value] of Object.entries(p.headers ?? {})) {
					if (/[\r\n]/.test(value)) throw Error("invalid header");
					lines.push(name + ": " + value);
				}
				return [...lines, "", p.body ?? "", ""].join("\r\n");
			})
			.join("") +
		"--" +
		boundary +
		"--\r\n";
	const response = await fetch(calendar + "/batch/calendar/v3", {
		...common,
		method: "POST",
		headers: {
			...common.headers,
			"Content-Type": "multipart/mixed; boundary=" + boundary,
		},
		body,
	});
	if (!response.ok) throw new GoogleFailure(response.status + "-batch");
	const delimiter = /boundary="?([^";\s]+)/i.exec(
		response.headers.get("Content-Type") ?? "",
	)?.[1];
	if (!delimiter) throw Error("batch boundary");
	const sections = (await response.text())
		.replaceAll("\r\n", "\n")
		.split("--" + delimiter);
	if (
		sections.length !== parts.length + 2 ||
		!sections.at(-1)?.startsWith("--")
	)
		throw Error("incomplete batch");
	return sections.slice(1, -1).map((section, i) => {
		const headersEnd = section.indexOf("\n\n");
		const id = /^Content-ID:\s*<response-item-(\d+)>/im.exec(
			section.slice(0, headersEnd),
		);
		const http = section.slice(headersEnd + 2);
		const status = /^HTTP\/\d(?:\.\d)? (\d{3})\b/.exec(http);
		const end = http.indexOf("\n\n");
		if (!status || headersEnd < 0 || end < 0 || (id && Number(id[1]) !== i))
			throw Error("invalid batch");
		return { status: Number(status[1]), body: http.slice(end + 2) };
	});
}

export async function writeBlocks(
	access: string,
	writes: Write[],
	title: string,
	titleHash: string,
) {
	const parts = writes.map(
		({ method, remote, marker, start, end, etag }): Part => {
			if (method !== "POST" && !etag) throw Error("missing etag");
			return {
				method,
				path:
					eventsPath +
					(method === "POST" ? "" : "/" + encodeURIComponent(remote)) +
					"?sendUpdates=none" +
					(method === "DELETE" ? "" : "&fields=id"),
				headers: {
					"Content-Type": "application/json",
					...(etag ? { "If-Match": etag } : {}),
				},
				body:
					method === "DELETE"
						? undefined
						: JSON.stringify({
								...(method === "POST" ? { id: remote } : {}),
								summary: title,
								visibility: "private",
								transparency: "opaque",
								reminders: { useDefault: false, overrides: [] },
								start: { dateTime: new Date(start).toISOString() },
								end: { dateTime: new Date(end).toISOString() },
								extendedProperties: {
									private: { chobitcal: marker, chobitcalTitleHash: titleHash },
								},
							}),
			};
		},
	);
	const results = await sendParts(access, parts);
	const conflicts = writes.filter(
		(w, i) =>
			(w.method === "POST" && results[i].status === 409) ||
			(w.method === "PATCH" && results[i].status === 412),
	);
	const confirmed = await lookupMany(
		access,
		conflicts.map((w) => w.remote),
	);
	for (const [i, { status, body }] of results.entries()) {
		const w = writes[i];
		if (status >= 200 && status < 300) {
			if (w.method !== "DELETE" && JSON.parse(body).id !== w.remote)
				throw Error("unexpected id");
			continue;
		}
		if (w.method === "DELETE" && (status === 404 || status === 410)) continue;
		// The previous attempt may have committed at Google before its response was lost.
		if (
			(w.method === "POST" && status === 409) ||
			(w.method === "PATCH" && status === 412)
		) {
			const item = confirmed.get(w.remote);
			const meta = item?.extendedProperties?.private;
			if (
				item &&
				meta?.chobitcal === w.marker &&
				meta.chobitcalTitleHash === titleHash &&
				Date.parse(item.start?.dateTime ?? "") === w.start &&
				Date.parse(item.end?.dateTime ?? "") === w.end &&
				item.visibility === "private" &&
				item.transparency !== "transparent" &&
				item.reminders?.useDefault === false &&
				!item.reminders.overrides?.length &&
				!item.attendees?.length &&
				!item.attendeesOmitted &&
				!item.recurringEventId
			)
				continue;
		}
		throw new GoogleFailure(status + "-write");
	}
}
