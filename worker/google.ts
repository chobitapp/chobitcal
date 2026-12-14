import type { Entry } from "../src/sync.ts";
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
	extendedProperties?: { private?: { chobitcal?: string } };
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
		timeMax: new Date(now + 60 * 86400000).toISOString(),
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
export async function lookup(access: string, id: string) {
	const url =
		endpoint +
		"/" +
		encodeURIComponent(id) +
		"?fields=id,etag,status,start,end,visibility,transparency,reminders,recurringEventId,attendeesOmitted,attendees(self),extendedProperties/private";
	try {
		const item = await google<EventItem>(url, auth(access));
		return item.status === "cancelled" ? null : item;
	} catch (err) {
		if (err instanceof GoogleFailure && /^(404|410)-/.test(err.message))
			return null;
		throw err;
	}
}

export async function writeBlock(
	access: string,
	method: "POST" | "PATCH" | "DELETE",
	b: { remote: string; marker: string; start: number; end: number },
	etag?: string,
) {
	if (method !== "POST" && !etag) throw Error("missing etag");
	const body = {
		...(method === "POST" ? { id: b.remote } : {}),
		summary: "予定あり",
		visibility: "private",
		transparency: "opaque",
		reminders: { useDefault: false, overrides: [] },
		start: { dateTime: new Date(b.start).toISOString() },
		end: { dateTime: new Date(b.end).toISOString() },
		extendedProperties: { private: { chobitcal: b.marker } },
	};
	const url =
		endpoint +
		(method === "POST" ? "" : "/" + encodeURIComponent(b.remote)) +
		"?sendUpdates=none" +
		(method === "DELETE" ? "" : "&fields=id");
	const response = await fetch(url, {
		method,
		redirect: "manual",
		signal: AbortSignal.timeout(15000),
		headers: {
			...auth(access).headers,
			"Content-Type": "application/json",
			...(etag ? { "If-Match": etag } : {}),
		},
		body: method === "DELETE" ? undefined : JSON.stringify(body),
	});
	if (!response.ok) throw Error("write");
	if (
		method !== "DELETE" &&
		((await response.json()) as { id: string }).id !== b.remote
	)
		throw Error("unexpected id");
}
