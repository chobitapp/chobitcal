import { Hono } from "hono";
import { getCookie, setCookie } from "hono/cookie";

import {
	scope,
	token,
	identity,
	writeScope,
	seal,
	callback,
	nonce,
	digest,
	GoogleFailure,
} from "./google.ts";
import {
	queue,
	type Env,
	locked,
	execute,
	scheduled,
	snapshot,
	SyncError,
} from "./sync.ts";
import { type Rule } from "../src/sync.ts";

type Session = { email: string; owner: string; hash: string };
type Account = {
	id: string;
	email: string;
	source: number;
	target: number;
	writable: number;
};
const app = new Hono<{
	Bindings: Env;
	Variables: { session: Session | null; step?: string };
}>();
const destination = "/?google";
const failure = destination + "&error=oauth";
const cookie = (env: Env, maxAge: number) => ({
	httpOnly: true,
	secure: env.APP_ORIGIN.startsWith("https:"),
	sameSite: "Lax" as const,
	path: "/api",
	maxAge,
});
app.onError((err, c) =>
	err instanceof SyncError
		? c.json({ error: err.message }, 409)
		: c.req.path === "/api/oauth/callback"
			? c.redirect(
					failure +
						"&step=" +
						(c.get("step") ?? "state") +
						(err instanceof GoogleFailure
							? "-" + err.message
							: err instanceof TypeError
								? "-network"
								: "-other"),
				)
			: c.json({ error: "処理に失敗しました。再試行してください。" }, 500),
);
app.use("/api/*", async (c, next) => {
	c.header("Cache-Control", "no-store");
	c.header("Referrer-Policy", "no-referrer");
	const env = c.env;
	if (
		(env.SYNC_MODE === "preview" && !env.ADMIN_EMAIL) ||
		!env.GOOGLE_CLIENT_ID ||
		!env.GOOGLE_CLIENT_SECRET ||
		!env.TOKEN_KEY ||
		!env.APP_ORIGIN
	)
		return c.json({ configured: false }, 503);
	const url = new URL(c.req.url);
	if (
		url.origin !== env.APP_ORIGIN ||
		(!["localhost", "127.0.0.1"].includes(url.hostname) &&
			url.protocol !== "https:") ||
		(c.req.method !== "GET" && c.req.header("Origin") !== env.APP_ORIGIN)
	)
		return c.json({ error: "アクセスできません。" }, 403);
	const sid = getCookie(c, "session");
	const session = sid
		? await env.DB.prepare(
				"SELECT owner,hash,email FROM sessions WHERE hash=? AND expires>?",
			)
				.bind(await digest(sid), Date.now())
				.first<Session>()
		: null;
	if (
		env.SYNC_MODE === "preview" &&
		session &&
		session.email !== env.ADMIN_EMAIL.toLowerCase()
	)
		return c.json({ error: "アクセスできません。" }, 403);
	c.set("session", session);
	if (
		!session &&
		!["/api/status", "/api/login", "/api/oauth/callback"].includes(url.pathname)
	)
		return c.json({ error: "ログインしてください。" }, 401);
	await next();
});
const syncStatus = (env: Env, owner: string) =>
	env.DB.prepare(
		"SELECT enabled,last_result,last_success,block_title,done,total,automatic FROM sync_state LEFT JOIN sync_jobs USING(owner) WHERE owner=?",
	)
		.bind(owner)
		.first();
app.get("/api/progress", async (c) =>
	c.json({ sync: await syncStatus(c.env, c.get("session")!.owner) }),
);
app.get("/api/status", async (c) => {
	const session = c.get("session");
	if (!session) return c.json({ configured: true, authenticated: false });
	const { results } = await c.env.DB.prepare(
		"SELECT id,email,source,target,writable FROM accounts WHERE owner=? ORDER BY email",
	)
		.bind(session.owner)
		.all<Account>();
	return c.json({
		configured: true,
		authenticated: true,
		email: session.email,
		previewOnly: c.env.SYNC_MODE === "preview",
		imported: await c.env.DB.prepare(
			"SELECT count(*) AS total FROM blocks WHERE owner=?",
		)
			.bind(session.owner)
			.first(),
		missingAccounts:
			(
				await c.env.DB.prepare(
					"SELECT count(*) AS n FROM (SELECT source AS id FROM blocks WHERE owner=? UNION SELECT target AS id FROM blocks WHERE owner=?) b WHERE NOT EXISTS (SELECT 1 FROM accounts a WHERE a.owner=? AND a.id=b.id)",
				)
					.bind(session.owner, session.owner, session.owner)
					.first<{ n: number }>()
			)?.n ?? 0,
		sync: await syncStatus(c.env, session.owner),
		accounts: results.map((a) => ({
			...a,
			source: !!a.source,
			writable: !!a.writable,
			target: !!a.target,
		})),
	});
});
app.post("/api/:purpose{login|connect}", async (c) => {
	const purpose = c.req.param("purpose"),
		connect = purpose === "connect";
	const state = nonce(),
		verifier = nonce(),
		now = Date.now(),
		db = c.env.DB;
	let writeAccount: string | null = null;
	if (
		connect &&
		c.req
			.header("content-type")
			?.startsWith("application/x-www-form-urlencoded")
	) {
		const id = (await c.req.formData()).get("write");
		if (typeof id === "string") {
			const account = await db
				.prepare("SELECT id FROM accounts WHERE owner=? AND id=?")
				.bind(c.get("session")!.owner, id)
				.first();
			if (!account) return c.redirect(failure);
			writeAccount = id;
		}
	}
	await db.batch([
		db.prepare("DELETE FROM oauth_states WHERE expires<=?").bind(now),
		db.prepare("DELETE FROM sessions WHERE expires<=?").bind(now),
		db
			.prepare(
				"INSERT INTO oauth_states(state,verifier,purpose,session_hash,expires,write_account) VALUES(?,?,?,?,?,?)",
			)
			.bind(
				state,
				verifier,
				purpose,
				c.get("session")?.hash ?? null,
				now + 600000,
				writeAccount,
			),
	]);
	setCookie(c, "oauth", state, cookie(c.env, 600));
	const params = new URLSearchParams({
		client_id: c.env.GOOGLE_CLIENT_ID,
		redirect_uri: callback(c.env),
		response_type: "code",
		state,
		scope: connect
			? "openid email " + (writeAccount ? writeScope : scope)
			: "openid email",
		code_challenge: await digest(verifier),
		code_challenge_method: "S256",
		prompt: connect ? "select_account consent" : "select_account",
		access_type: connect ? "offline" : "online",
	});
	return c.redirect(
		"https://accounts.google.com/o/oauth2/v2/auth?" + params,
		303,
	);
});
app.get("/api/oauth/callback", async (c) => {
	const state = c.req.query("state"),
		code = c.req.query("code"),
		env = c.env;
	if (!state || state !== getCookie(c, "oauth")) return c.redirect(failure);
	setCookie(c, "oauth", "", cookie(env, 0));
	const flow = await env.DB.prepare(
		"DELETE FROM oauth_states WHERE state=? AND expires>? RETURNING verifier,purpose,session_hash,write_account",
	)
		.bind(state, Date.now())
		.first<{
			verifier: string;
			purpose: string;
			session_hash: string | null;
			write_account: string | null;
		}>();
	const session = c.get("session");
	if (!code || !flow || flow.session_hash !== (session?.hash ?? null))
		return c.redirect(failure);
	c.set("step", "token");
	const tokens = await token(env, {
		code,
		code_verifier: flow.verifier,
		redirect_uri: callback(env),
		grant_type: "authorization_code",
	});
	c.set("step", "identity");
	const user = await identity(tokens.access_token);
	c.set("step", "save");
	if (flow.purpose === "login") {
		if (
			env.SYNC_MODE === "preview" &&
			user.email.toLowerCase() !== env.ADMIN_EMAIL.toLowerCase()
		)
			return c.redirect(failure);
		const sid = nonce();
		await env.DB.prepare(
			"INSERT INTO sessions(hash,owner,email,expires) VALUES(?,?,?,?)",
		)
			.bind(
				await digest(sid),
				user.sub,
				user.email.toLowerCase(),
				Date.now() + 86400000,
			)
			.run();
		setCookie(c, "session", sid, cookie(env, 86400));
	} else {
		if (
			!session ||
			!tokens.refresh_token ||
			(flow.write_account && flow.write_account !== user.sub) ||
			!tokens.scope
				?.split(" ")
				.includes(flow.write_account ? writeScope : scope)
		)
			return c.redirect(failure);
		const cipher = await seal(
			env.TOKEN_KEY,
			session.owner + ":" + user.sub,
			tokens.refresh_token,
		);
		await locked(env, session.owner, async () => {
			await env.DB.prepare(
				"INSERT INTO accounts(owner,id,email,ciphertext,writable) VALUES(?,?,?,?,?) ON CONFLICT(owner,id) DO UPDATE SET email=excluded.email,ciphertext=excluded.ciphertext,writable=excluded.writable",
			)
				.bind(
					session.owner,
					user.sub,
					user.email,
					cipher,
					flow.write_account ? 1 : 0,
				)
				.run();
		});
	}
	return c.redirect(destination);
});
app.post("/api/logout", async (c) => {
	await c.env.DB.prepare("DELETE FROM sessions WHERE hash=?")
		.bind(c.get("session")!.hash)
		.run();
	setCookie(c, "session", "", cookie(c.env, 0));
	return c.redirect(destination, 303);
});
app.post("/api/disconnect", async (c) => {
	const id = String((await c.req.formData()).get("id")),
		owner = c.get("session")!.owner,
		db = c.env.DB;
	return locked(c.env, owner, async () => {
		if (
			await db
				.prepare(
					"SELECT remote FROM blocks WHERE owner=? AND (target=? OR source=?) LIMIT 1",
				)
				.bind(owner, id, id)
				.first()
		)
			return c.redirect(destination + "&cleanup=1", 303);
		await db
			.prepare("DELETE FROM accounts WHERE owner=? AND id=?")
			.bind(owner, id)
			.run();
		return c.redirect(destination, 303);
	});
});
app.post("/api/pause", async (c) => {
	const owner = c.get("session")!.owner;
	return locked(c.env, owner, async () => {
		await c.env.DB.prepare("UPDATE sync_state SET enabled=0 WHERE owner=?")
			.bind(owner)
			.run();
		return c.json({ ok: true });
	});
});
app.post("/api/:operation{preview|settings|sync}", async (c) => {
	const owner = c.get("session")!.owner,
		db = c.env.DB;
	const operation = c.req.param("operation");
	const body = await c.req
		.json<{
			rules: Rule[];
			fingerprint: string;
			automatic: boolean;
			blockTitle?: string;
		}>()
		.catch(() => null);
	// Older clients send the preview/settings rules as an array.
	const rules =
		Array.isArray(body) && operation !== "sync" ? body : body?.rules;
	const blockTitle = body?.blockTitle;
	if (!Array.isArray(rules))
		return c.json({ error: "設定を確認してください。" }, 400);
	try {
		if (operation === "sync" && c.env.SYNC_MODE === "preview")
			return c.json(
				{ error: "本番移行後のローカル環境ではプレビューのみ利用できます。" },
				403,
			);
		if (operation === "sync") {
			if (
				!body ||
				typeof body.fingerprint !== "string" ||
				typeof body.automatic !== "boolean"
			)
				return c.json({ error: "件数を確認してください。" }, 400);
			const job = await execute(c.env, owner, {
				rules,
				fingerprint: body.fingerprint,
				automatic: body.automatic,
				blockTitle,
			});
			return c.json(job, job.total ? 202 : 200);
		}
		return await locked(c.env, owner, async () => {
			const s = await snapshot(c.env, owner, rules, blockTitle);
			if (operation === "settings") {
				if (
					(await db
						.prepare("SELECT owner FROM sync_state WHERE owner=? AND enabled=1")
						.bind(owner)
						.first()) ||
					s.mapped.size
				)
					throw new SyncError("同期を実行して設定を変更してください。");
				await db.batch([
					...s.rules.map((r) =>
						db
							.prepare(
								"UPDATE accounts SET source=?,target=? WHERE owner=? AND id=?",
							)
							.bind(+r.source, +r.target, owner, r.id),
					),
					db
						.prepare("UPDATE sync_state SET block_title=? WHERE owner=?")
						.bind(s.blockTitle, owner),
				]);
				return c.json({ ok: true });
			}
			return c.json({ counts: s.counts, fingerprint: s.fingerprint });
		});
	} catch (e) {
		return c.json(
			{
				error:
					e instanceof SyncError
						? e.message
						: "同期対象を確認できませんでした。",
			},
			502,
		);
	}
});
export { app };
export default { fetch: app.fetch, scheduled, queue };
