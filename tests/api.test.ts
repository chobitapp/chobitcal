import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import {
	consume,
	type Env,
	scheduled as enqueueScheduled,
} from "../worker/sync.ts";
import { app } from "../worker/index.ts";
import { scope, writeScope, unseal } from "../worker/google.ts";

const origin = "http://127.0.0.1:5173";
function fixture() {
	const db = new DatabaseSync(":memory:");
	db.exec(readFileSync("migrations/0001_accounts.sql", "utf8"));
	db.exec(readFileSync("migrations/0002_sync.sql", "utf8"));
	db.exec(readFileSync("migrations/0003_block_title.sql", "utf8"));
	db.exec(readFileSync("migrations/0004_sync_jobs.sql", "utf8"));
	function prepare(sql: string) {
		return {
			bind(...args: (string | number | null)[]) {
				const stmt = db.prepare(sql);
				return {
					first: () => stmt.get(...args) ?? null,
					run: () => stmt.run(...args),
					all: () => ({ results: stmt.all(...args) }),
				};
			},
		};
	}
	const tickets: { id: string; cursor: number }[] = [];
	const env = {
		SYNC_QUEUE: {
			async send(body: (typeof tickets)[number]) {
				tickets.push(body);
			},
			async sendBatch(messages: { body: (typeof tickets)[number] }[]) {
				tickets.push(...messages.map((m) => m.body));
			},
		},
		DB: {
			prepare,
			batch: (rows: { run: () => unknown }[]) => rows.map((r) => r.run()),
		},
		ADMIN_EMAIL: "me@example.com",
		APP_ORIGIN: origin,
		TOKEN_KEY: btoa("x".repeat(32)),
		GOOGLE_CLIENT_ID: "client",
		GOOGLE_CLIENT_SECRET: "secret",
	};
	const cookies = new Map<string, string>();
	async function call(path: string, body?: string, from = origin) {
		const response = await app.request(
			origin + "/api/" + path,
			{
				method: body === undefined ? "GET" : "POST",
				headers: {
					Origin: from,
					Cookie: Array.from(cookies, ([k, v]) => k + "=" + v).join("; "),
					"Content-Type": body?.startsWith("write=")
						? "application/x-www-form-urlencoded"
						: "application/json",
				},
				body,
			},
			env,
		);
		for (const raw of response.headers.getSetCookie()) {
			const [k, v] = raw.split(";")[0].split("=");
			cookies.set(k, v);
		}
		return response;
	}
	async function start(action: string) {
		const res = await call(action, "");
		assert.equal(res.status, 303);
		const params = new URL(res.headers.get("location")!).searchParams;
		assert.equal(params.get("scope")?.includes(scope), action === "connect");
		assert.ok(params.get("code_challenge"));
		return "oauth/callback?code=test&state=" + params.get("state");
	}
	const runtime = env as unknown as Env;
	async function drain() {
		let failure: unknown;
		while (tickets.length) {
			try {
				await consume(runtime, tickets.shift()!, 4);
			} catch (e) {
				failure ??= e;
			}
		}
		if (failure) throw failure;
	}
	async function scheduled() {
		await enqueueScheduled(null, runtime);
		await drain();
	}
	return { call, start, db, env, tickets, runtime, drain, scheduled };
}

test("確認済みメールによる認証、ワンタイムstate、暗号化、再連携、全ページ集計、取得失敗", async (t) => {
	const { call, start, db, env } = fixture();
	let email = "other@example.com",
		fail = false;
	const now = Date.now();
	const event = {
		id: "secret-id",
		start: { dateTime: new Date(now + 60000).toISOString() },
		end: { dateTime: new Date(now + 120000).toISOString() },
	};
	t.mock.method(
		globalThis,
		"fetch",
		async (url: string, options: RequestInit) => {
			if (url.endsWith("/token"))
				return Response.json({
					access_token:
						new URLSearchParams(String(options.body)).get("refresh_token") ??
						"access",
					refresh_token: "refresh-" + email[0],
					scope,
				});
			if (url.endsWith("/userinfo"))
				return Response.json({
					sub: email[0],
					email,
					email_verified: email !== "other@example.com",
				});
			if (
				new Headers(options.headers).get("Authorization") === "Bearer refresh-b"
			)
				return Response.json({ items: [] });
			const params = new URL(url).searchParams;
			assert.equal(options.method ?? "GET", "GET");
			assert.doesNotMatch(
				params.get("fields")!,
				/summary|description|location|email/,
			);
			if (params.has("pageToken"))
				return fail
					? new Response("", { status: 403 })
					: Response.json({ items: [{ ...event, id: "second" }] });
			return Response.json({
				items: [
					event,
					{ id: "day", start: { date: "2026-12-15" } },
					{ ...event, id: "free", transparency: "transparent" },
					{
						...event,
						id: "no",
						attendees: [{ self: true, responseStatus: "declined" }],
					},
					{
						...event,
						id: "copy",
						extendedProperties: { private: { chobitcal: "1" } },
					},
				],
				nextPageToken: "next",
			});
		},
	);
	assert.equal((await call("connect", "")).status, 401);
	assert.equal((await call("login", "", "https://example.org")).status, 403);
	assert.match(
		(await call(await start("login"))).headers.get("location")!,
		/error/,
	);
	email = env.ADMIN_EMAIL;
	const callback = await start("login");
	assert.equal((await call(callback)).headers.get("location"), "/?google");
	assert.match((await call(callback)).headers.get("location")!, /error/);
	for (email of ["a@example.com", "b@example.com"]) {
		assert.equal(
			(await call(await start("connect"))).headers.get("location"),
			"/?google",
		);
	}
	const row = db.prepare("SELECT ciphertext FROM accounts WHERE id='a'").get()!;
	assert.notEqual(row.ciphertext, "refresh-a");
	await assert.rejects(unseal(env.TOKEN_KEY, "m:b", String(row.ciphertext)));
	const rules = JSON.stringify([
		{ id: "a", source: true, target: false },
		{ id: "b", source: false, target: true },
	]);
	assert.deepEqual(
		((await (await call("preview", rules)).json()) as { counts: unknown })
			.counts,
		[{ id: "b", count: 2, create: 2, update: 0, remove: 0 }],
	);
	assert.equal((await call("settings", rules)).status, 200);
	const settings = (blockTitle: unknown) =>
		JSON.stringify({ rules: JSON.parse(rules), blockTitle });
	for (const invalid of ["", "  ", 123, "bad\nx", "a".repeat(61)])
		assert.equal((await call("preview", settings(invalid))).ok, false);
	assert.equal((await call("settings", settings("  Busy  "))).status, 200);
	await call(await start("connect"));
	const status = await (await call("status")).text();
	assert.doesNotMatch(status, /refresh|ciphertext|secret-id/);
	assert.equal(JSON.parse(status).accounts[1].target, true);
	assert.equal(JSON.parse(status).sync.block_title, "Busy");
	fail = true;
	assert.equal((await call("preview", rules)).status, 502);
	await call("logout", "");
	assert.equal((await call("preview", rules)).status, 401);
	db.close();
});

test("手動同期と定期実行が同じ対応を使い、応答喪失・競合・手動削除から復旧する", async (t) => {
	const { db, env, drain, scheduled } = fixture();
	const { seal } = await import("../worker/google.ts");
	const { execute, snapshot, locked } = await import("../worker/sync.ts");
	const runtime = env as unknown as Parameters<typeof execute>[0];
	for (const id of ["a", "b"]) {
		const encrypted = await seal(env.TOKEN_KEY, "owner:" + id, id);
		db.prepare(
			"INSERT INTO accounts(owner,id,email,ciphertext,source,target,writable) VALUES('owner',?,?,?,?,?,?)",
		).run(id, id + "@example.com", encrypted, +(id === "a"), +(id === "b"), 0);
	}
	const start = Date.now() + 86400000;
	let source = true,
		offset = 0,
		failRead = false,
		loseResponse = true;
	const remote = new Map<string, any>();
	let expectedTitle = "予定あり";
	const methods: string[] = [];
	t.mock.method(
		globalThis,
		"fetch",
		async (url: string, options: RequestInit) => {
			if (url.endsWith("/token"))
				return Response.json({
					access_token: new URLSearchParams(String(options.body)).get(
						"refresh_token",
					),
				});
			const headers = new Headers(options.headers);
			const id = new URL(url).pathname.split("/").pop()!;
			if (headers.get("Authorization") === "Bearer a") {
				assert.equal(options.method, undefined);
				if (failRead) return new Response("", { status: 503 });
				return Response.json({
					items: source
						? [
								{
									id: "a-original",
									start: { dateTime: new Date(start + offset).toISOString() },
									end: {
										dateTime: new Date(start + offset + 3600000).toISOString(),
									},
								},
							]
						: [],
				});
			}
			assert.equal(headers.get("Authorization"), "Bearer b");
			if (!options.method) {
				if (id === "events")
					return Response.json({ items: [...remote.values()] });
				return remote.has(id)
					? Response.json(remote.get(id))
					: Response.json({}, { status: 404 });
			}
			methods.push(options.method);
			if (options.method !== "POST")
				assert.equal(headers.get("If-Match"), remote.get(id).etag);
			if (options.method === "DELETE") {
				remote.delete(id);
				return new Response(null, { status: 204 });
			}
			const body = JSON.parse(String(options.body));
			assert.equal(body.summary, expectedTitle);
			assert.equal(
				typeof body.extendedProperties.private.chobitcalTitleHash,
				"string",
			);
			assert.equal(body.visibility, "private");
			assert.equal(body.transparency, "opaque");
			assert.equal(body.reminders.useDefault, false);
			assert.doesNotMatch(
				JSON.stringify(body),
				/a-original|example.com|description|attendees|conferenceData/,
			);
			const eventId = body.id ?? id;
			remote.set(eventId, {
				...body,
				id: eventId,
				etag: "version" + methods.length,
			});
			if (loseResponse) {
				loseResponse = false;
				throw Error("lost response");
			}
			return Response.json({ id: eventId });
		},
	);
	const approve = async () => {
		const { fingerprint, rules } = await snapshot(runtime, "owner");
		return { rules, fingerprint, automatic: true };
	};
	const run = async () => {
		await execute(runtime, "owner", await approve());
		await drain();
	};
	await scheduled();
	await assert.rejects(run(), /書き込み/);
	assert.equal(methods.length, 0);
	db.prepare("UPDATE accounts SET writable=1 WHERE id='b'").run();
	const stale = await approve();
	offset = 60000;
	await assert.rejects(execute(runtime, "owner", stale), /変わりました/);
	await locked(runtime, "owner", async () => {
		await assert.rejects(run(), /同期処理中/);
	});
	await assert.rejects(run(), /再試行/);
	assert.equal(remote.size, 1);
	await run();
	assert.deepEqual(methods, ["POST"]);
	db.exec("SAVEPOINT missing_mapping; DELETE FROM blocks");
	await assert.rejects(scheduled(), /重複/);
	assert.deepEqual(methods, ["POST"]);
	db.exec("ROLLBACK TO missing_mapping; RELEASE missing_mapping");
	offset = 120000;
	await scheduled();
	assert.deepEqual(methods, ["POST", "PATCH"]);
	const old = [...remote.keys()][0];
	delete remote.get(old).extendedProperties.private.chobitcalTitleHash;
	await scheduled();
	assert.deepEqual(methods, ["POST", "PATCH"]);
	const renamed = await snapshot(runtime, "owner", undefined, "Busy");
	assert.equal(renamed.counts[0].update, 1);
	assert.equal(renamed.counts[0].create, 0);
	const renameApproval = {
		rules: renamed.rules,
		blockTitle: "Busy",
		automatic: true,
		fingerprint: renamed.fingerprint,
	};
	await assert.rejects(
		execute(runtime, "owner", { ...renameApproval, blockTitle: "Other" }),
		/変わりました/,
	);
	expectedTitle = "Busy";
	await execute(runtime, "owner", renameApproval);
	await drain();
	assert.equal(remote.get(old).summary, "Busy");
	await scheduled();
	assert.deepEqual(methods, ["POST", "PATCH", "PATCH"]);
	remote.clear();
	await scheduled();
	assert.equal(remote.has(old), false);
	const generated = [...remote.values()][0];
	const marker = generated.extendedProperties.private.chobitcal;
	generated.extendedProperties.private.chobitcal = "other";
	await assert.rejects(scheduled(), /管理情報/);
	generated.extendedProperties.private.chobitcal = marker;
	source = false;
	failRead = true;
	await assert.rejects(scheduled(), /取得/);
	assert.equal(remote.size, 1);
	failRead = false;
	await scheduled();
	assert.deepEqual(methods, ["POST", "PATCH", "PATCH", "POST", "DELETE"]);
	assert.equal(remote.size, 0);
	assert.equal(db.prepare("SELECT count(*) AS n FROM blocks").get()?.n, 0);
	db.close();
});

test("書き込み再認可では選択したGoogleアカウントと権限の両方を検証する", async (t) => {
	const { call, start, db } = fixture();
	let email = "me@example.com",
		granted = scope;
	t.mock.method(globalThis, "fetch", async (url: string) =>
		Response.json(
			url.endsWith("/token")
				? { access_token: "token", refresh_token: "secret", scope: granted }
				: url.endsWith("/userinfo")
					? {
							sub: email[0],
							email,
							email_verified: email !== "other@example.com",
						}
					: { items: [] },
		),
	);
	await call(await start("login"));
	email = "a@example.com";
	await call(await start("connect"));
	const upgrade = async () => {
		const res = await call("connect", "write=a");
		const url = new URL(res.headers.get("location")!);
		assert.equal(url.searchParams.get("scope"), "openid email " + writeScope);
		return (
			await call(
				"oauth/callback?code=test&state=" + url.searchParams.get("state"),
			)
		).headers.get("location");
	};
	assert.match((await upgrade())!, /error/);
	granted = writeScope;
	email = "b@example.com";
	assert.match((await upgrade())!, /error/);
	assert.equal(db.prepare("SELECT writable FROM accounts").get()?.writable, 0);
	email = "a@example.com";
	assert.equal(await upgrade(), "/?google");
	assert.equal(db.prepare("SELECT writable FROM accounts").get()?.writable, 1);
	const rules = [{ id: "a", source: true, target: true }];
	const preview = (await (
		await call("preview", JSON.stringify({ rules, blockTitle: "–" }))
	).json()) as { fingerprint: string };
	const res = await call(
		"sync",
		JSON.stringify({
			rules,
			automatic: true,
			blockTitle: "–",
			fingerprint: preview.fingerprint,
		}),
	);
	assert.equal(res.status, 200);
	assert.equal(db.prepare("SELECT enabled FROM sync_state").get()?.enabled, 1);
	assert.equal((await call("pause", "{}")).status, 200);
	assert.equal(db.prepare("SELECT enabled FROM sync_state").get()?.enabled, 0);
	db.close();
});

test("移行後は未連携のアカウントを数え、ローカル実行と未設定での一括削除を防ぐ", async (t) => {
	const { db, call, env, start } = fixture();
	t.mock.method(globalThis, "fetch", async (url: string) =>
		Response.json(
			url.endsWith("/token")
				? { access_token: "access", refresh_token: "secret", scope }
				: { sub: "m", email: "me@example.com", email_verified: true },
		),
	);
	db.prepare(
		"INSERT INTO blocks(owner,source,event,target,remote,marker,start,end,pending) VALUES('m','a','original','b','remote','private-marker',1,2,0)",
	).run();
	await call(await start("login"));
	const status = (await (await call("status")).json()) as StatusForTest;
	type StatusForTest = {
		missingAccounts: number;
		imported: { total: number };
		sync: null;
	};
	assert.equal(status.missingAccounts, 2);
	assert.equal(status.imported.total, 1);
	assert.equal(status.sync, null);
	assert.doesNotMatch(JSON.stringify(status), /private-marker|remote|original/);
	const res = await call("preview", "[]");
	assert.equal(res.status, 502);
	assert.match(await res.text(), /初回/);
	Object.assign(env, { SYNC_MODE: "preview" });
	assert.equal(
		(
			await call(
				"sync",
				JSON.stringify({ rules: [], fingerprint: "x", automatic: true }),
			)
		).status,
		403,
	);
	assert.equal(db.prepare("SELECT count(*) AS n FROM blocks").get()?.n, 1);
	db.close();
});

test("ログインした所有者以外の連携先、対応件数、同期状態を返さず変更しない", async (t) => {
	const { db, call, start } = fixture();
	t.mock.method(globalThis, "fetch", async (url: string) =>
		Response.json(
			url.endsWith("/token")
				? { access_token: "access" }
				: { sub: "me", email: "me@example.com", email_verified: true },
		),
	);
	db.prepare(
		"INSERT INTO accounts(owner,id,email,ciphertext) VALUES('other','foreign','foreign@example.com','encrypted')",
	).run();
	db.prepare(
		"INSERT INTO blocks(owner,source,event,target,remote,marker,start,end,pending) VALUES('other','foreign','event','target','remote','marker',1,2,0)",
	).run();
	db.prepare(
		"INSERT INTO sync_state(owner,admin,enabled,last_result) VALUES('other','me@example.com',1,'private')",
	).run();
	await call(await start("login"));
	const state = (await (await call("status")).json()) as {
		accounts: unknown[];
		imported: { total: number };
		sync: unknown;
		missingAccounts: number;
	};
	assert.deepEqual(state.accounts, []);
	assert.equal(state.imported.total, 0);
	assert.equal(state.missingAccounts, 0);
	assert.equal(state.sync, null);
	assert.match(
		(await call("connect", "write=foreign")).headers.get("location")!,
		/error/,
	);
	assert.equal(
		(
			await call(
				"settings",
				JSON.stringify([{ id: "foreign", source: true, target: true }]),
			)
		).ok,
		false,
	);
	await call("pause", "{}");
	assert.equal(
		db.prepare("SELECT enabled FROM sync_state WHERE owner='other'").get()
			?.enabled,
		1,
	);
	assert.equal(
		db.prepare("SELECT target FROM accounts WHERE owner='other'").get()?.target,
		0,
	);
	db.close();
});

test("本番で異なる利用者がログインし、自分の連携先だけを取得できる", async (t) => {
	const { env, call, start, db } = fixture();
	Object.assign(env, { SYNC_MODE: "production" });
	let sub = "alice";
	t.mock.method(globalThis, "fetch", async (url: string) =>
		Response.json(
			url.endsWith("/token")
				? { access_token: "access", refresh_token: "refresh", scope }
				: { sub, email: sub + "@example.com", email_verified: true },
		),
	);
	for (const user of ["alice", "bob", "alice"]) {
		sub = user;
		assert.equal(
			(await call(await start("login"))).headers.get("location"),
			"/?google",
		);
		if (user === "bob")
			assert.deepEqual(
				((await (await call("status")).json()) as { accounts: unknown[] })
					.accounts,
				[],
			);
		await call(await start("connect"));
		const state = (await (await call("status")).json()) as {
			email: string;
			accounts: { id: string }[];
		};
		assert.equal(state.email, user + "@example.com");
		assert.deepEqual(
			state.accounts.map((a) => a.id),
			[user],
		);
		await call("logout", "");
	}
	db.close();
});

test("定期同期は失敗した利用者の後も続き、停止中の利用者を処理しない", async () => {
	const { scheduled, db } = fixture();
	db.exec(
		"INSERT INTO sync_state(owner,admin,enabled) VALUES('a','old',1),('b','',1),('c','',0); INSERT INTO blocks(owner,source,event,target,remote,marker,start,end,pending) VALUES('a','foreign','event','target','remote','marker',1,2,0)",
	);
	await assert.rejects(scheduled(), /初回/);
	assert.ok(
		db.prepare("SELECT last_success FROM sync_state WHERE owner='b'").get()
			?.last_success,
	);
	assert.equal(
		db.prepare("SELECT last_result FROM sync_state WHERE owner='c'").get()
			?.last_result,
		null,
	);
	db.close();
});

test("30日分の100件を分割し、部分成功・再配信・送信漏れがあっても一度だけ作成する", async (t) => {
	const { db, call, start, env, runtime, tickets, drain } = fixture();
	const { seal } = await import("../worker/google.ts");
	const { queue } = await import("../worker/sync.ts");
	const now = Date.now();
	for (const id of ["a", "b"])
		db.prepare(
			"INSERT INTO accounts(owner,id,email,ciphertext,source,target,writable) VALUES('me',?,?,?,?,?,1)",
		).run(
			id,
			id + "@example.com",
			await seal(env.TOKEN_KEY, "me:" + id, id),
			+(id === "a"),
			+(id === "b"),
		);
	db.prepare(
		"INSERT INTO blocks(owner,source,event,target,remote,marker,start,end,pending) VALUES('me','a','later','b','future','keep',?,?,0)",
	).run(now + 35 * 86400000, now + 36 * 86400000);
	const items = Array.from({ length: 100 }, (_, i) => ({
		id: "original-" + i,
		start: { dateTime: new Date(now + 3600000 + i * 60000).toISOString() },
		end: { dateTime: new Date(now + 7200000 + i * 60000).toISOString() },
	}));
	const remote = new Map<string, any>();
	let batches = 0;
	t.mock.method(
		globalThis,
		"fetch",
		async (url: string, options: RequestInit) => {
			if (url.endsWith("/token"))
				return Response.json({
					access_token:
						new URLSearchParams(String(options.body)).get("refresh_token") ??
						"login",
				});
			if (url.endsWith("/userinfo"))
				return Response.json({
					sub: "me",
					email: env.ADMIN_EMAIL,
					email_verified: true,
				});
			const u = new URL(url);
			if (u.pathname.endsWith("/events")) {
				assert.equal(
					Date.parse(u.searchParams.get("timeMax")!) -
						Date.parse(u.searchParams.get("timeMin")!),
					30 * 86400000,
				);
				return Response.json({
					items:
						new Headers(options.headers).get("Authorization") === "Bearer a"
							? items
							: [...remote.values()],
				});
			}
			if (u.pathname !== "/batch/calendar/v3") {
				const id = u.pathname.split("/").pop()!;
				assert.ok(remote.has(id));
				return Response.json(remote.get(id));
			}
			const ids = [
				...String(options.body).matchAll(/GET [^ ]+?events\/(\w+)\?/g),
			].map((m) => m[1]);
			if (ids.length) {
				const parts = ids
					.map(
						(id) =>
							"--look\r\nContent-Type: application/http\r\n\r\nHTTP/1.1 200 OK\r\n\r\n" +
							JSON.stringify(remote.get(id)) +
							"\r\n",
					)
					.join("");
				return new Response(parts + "--look--\r\n", {
					headers: { "Content-Type": "multipart/mixed; boundary=look" },
				});
			}
			batches++;
			const requests = String(options.body)
				.split("\r\n")
				.filter((line) => line.startsWith("{"))
				.map((line) => JSON.parse(line));
			assert.equal(requests.length, 20);
			const response =
				requests
					.map((body, i) => {
						const status =
							batches === 1 && i === 1 ? 429 : remote.has(body.id) ? 409 : 200;
						if (status === 200) remote.set(body.id, { ...body, etag: "v1" });
						return [
							"--reply",
							"Content-Type: application/http",
							"Content-ID: <response-item-" + i + ">",
							"",
							"HTTP/1.1 " + status + " Test",
							"Content-Type: application/json",
							"",
							JSON.stringify({ id: body.id }),
							"",
						].join("\r\n");
					})
					.join("") + "--reply--\r\n";
			return new Response(response, {
				headers: { "Content-Type": 'multipart/mixed; boundary="reply"' },
			});
		},
	);
	await call(await start("login"));
	const rules = [
		{ id: "a", source: true, target: false },
		{ id: "b", source: false, target: true },
	];
	const preview = (await (
		await call("preview", JSON.stringify(rules))
	).json()) as { fingerprint: string; counts: unknown };
	assert.deepEqual(preview.counts, [
		{ id: "b", count: 100, create: 100, update: 0, remove: 0 },
	]);
	const body = JSON.stringify({
		rules,
		automatic: true,
		fingerprint: preview.fingerprint,
	});
	assert.equal((await call("sync", body)).status, 202);
	assert.equal(remote.size, 0);
	assert.equal((await call("sync", body)).ok, false);
	const progress = async () =>
		(
			(await (await call("progress")).json()) as {
				sync: { done: number | null; total: number; enabled: number };
			}
		).sync;
	assert.equal((await progress()).total, 100);
	const first = tickets.shift()!;
	assert.deepEqual(Object.keys(first).sort(), ["cursor", "id"]);
	let retry = false;
	await queue(
		{
			messages: [
				{
					body: first,
					attempts: 1,
					retry() {
						retry = true;
					},
					ack() {
						assert.fail();
					},
				},
			],
		} as unknown as Parameters<typeof queue>[0],
		runtime,
	);
	assert.ok(retry);
	assert.equal((await progress()).done, 0);
	await consume(runtime, first, 2);
	assert.equal((await progress()).done, 20);
	await consume(runtime, first, 3);
	assert.equal(batches, 2);
	tickets.length = 0;
	db.prepare("UPDATE sync_jobs SET updated=?").run(Date.now() - 180000);
	await enqueueScheduled(null, runtime);
	assert.equal(tickets.length, 1);
	await drain();
	assert.equal(remote.size, 100);
	assert.equal(batches, 6);
	assert.equal((await progress()).done, null);
	assert.equal((await progress()).enabled, 1);
	assert.equal(
		db.prepare("SELECT count(*) AS n FROM blocks WHERE pending=0").get()?.n,
		101,
	);
	assert.equal(db.prepare("SELECT count(*) AS n FROM sync_chunks").get()?.n, 0);
	db.close();
});

test("期限切れのジョブはGoogleに書き込まず終了し、古いメッセージは無視する", async () => {
	const { db, runtime, call, tickets } = fixture();
	assert.equal((await call("progress")).status, 401);
	db.exec("INSERT INTO sync_state(owner,admin,enabled) VALUES('a','',1)");
	await enqueueScheduled(null, runtime);
	const ticket = tickets.shift()!;
	db.exec("UPDATE sync_jobs SET updated=0");
	await assert.rejects(consume(runtime, ticket, 1), /再開期限/);
	await consume(runtime, ticket, 2);
	assert.equal(db.prepare("SELECT count(*) AS n FROM sync_jobs").get()?.n, 0);
	assert.equal(
		db.prepare("SELECT last_success FROM sync_state").get()?.last_success,
		null,
	);
	db.close();
});
