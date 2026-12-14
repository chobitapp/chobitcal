import type {
	D1Database,
	Queue,
	MessageBatch,
} from "@cloudflare/workers-types";
import {
	defaultBlockTitle,
	syncUntil,
	blockTitleLimit,
	type Rule,
	type Block,
	type Entry,
	plan,
	routes,
	key,
} from "../src/sync.ts";
import {
	type Secrets,
	type EventItem,
	nonce,
	digest,
	unseal,
	token,
	readEntries,
	lookupMany,
	writeBlocks,
	type Write,
	GoogleFailure,
} from "./google.ts";

type Ticket = { id: string; cursor: number };
export type Env = Secrets & {
	SYNC_QUEUE: Pick<Queue<Ticket>, "send" | "sendBatch">;
	DB: D1Database;
	SYNC_MODE?: string;
};
type Mapping = Block & { remote: string; marker: string; pending: number };
type Account = {
	id: string;
	email: string;
	source: number;
	target: number;
	writable: number;
	ciphertext: string;
};
export class SyncError extends Error {}
const conflict =
	"設定または予定が変わりました。もう一度件数を確認してください。";
export async function locked<T>(
	env: Env,
	owner: string,
	action: (guard: () => Promise<void>) => Promise<T>,
	jobId?: string,
) {
	const db = env.DB,
		lease = nonce();
	const lock = await db
		.prepare(
			`INSERT INTO sync_state(owner,admin,lease,expires) VALUES(?,?,?,?)
 ON CONFLICT(owner) DO UPDATE SET lease=excluded.lease,expires=excluded.expires
 WHERE expires<=? RETURNING owner`,
		)
		.bind(
			owner,
			"", // Legacy NOT NULL column. Ownership is determined by Google sub.
			lease,
			Date.now() + 120000,
			Date.now(),
		)
		.first();
	if (!lock)
		throw new SyncError("同期処理中です。少し待って再試行してください。");
	const guard = async () => {
		const ok = await db
			.prepare(
				"UPDATE sync_state SET expires=? WHERE owner=? AND lease=? AND expires>? RETURNING owner",
			)
			.bind(Date.now() + 120000, owner, lease, Date.now())
			.first();
		if (!ok)
			throw new SyncError("同期の実行期限を過ぎました。再試行してください。");
	};
	try {
		const active = await db
			.prepare("SELECT id FROM sync_jobs WHERE owner=?")
			.bind(owner)
			.first<{ id: string }>();
		if (active?.id !== jobId)
			throw new SyncError("同期処理中です。完了までお待ちください。");
		return await action(guard);
	} finally {
		await db
			.prepare(
				"UPDATE sync_state SET lease=NULL,expires=0 WHERE owner=? AND lease=?",
			)
			.bind(owner, lease)
			.run();
	}
}

export async function snapshot(
	env: Env,
	owner: string,
	input?: Rule[],
	proposedTitle?: string,
) {
	const db = env.DB,
		now = Date.now();
	const state = await db
		.prepare("SELECT block_title FROM sync_state WHERE owner=?")
		.bind(owner)
		.first<{ block_title: string }>();
	const savedTitle = state?.block_title ?? defaultBlockTitle;
	const title = proposedTitle === undefined ? savedTitle : proposedTitle;
	if (
		typeof title !== "string" ||
		title.length > blockTitleLimit ||
		/[\p{Cc}\p{Zl}\p{Zp}]/u.test(title) ||
		!title.trim()
	)
		throw new SyncError(
			"件名は1〜" + blockTitleLimit + "文字の1行で入力してください。",
		);
	const blockTitle = title.trim();
	const titleHash = await digest(blockTitle);
	const accounts = (
		await db
			.prepare("SELECT * FROM accounts WHERE owner=? ORDER BY id")
			.bind(owner)
			.all<Account>()
	).results;
	const rules = accounts.map((a) => {
		if (!input) return { id: a.id, source: !!a.source, target: !!a.target };
		const r = input.find((r) => r?.id === a.id);
		if (!r || typeof r.source !== "boolean" || typeof r.target !== "boolean")
			throw new SyncError(conflict);
		return { id: a.id, source: r.source, target: r.target };
	});
	if (input && rules.length !== input.length) throw new SyncError(conflict);
	const links = routes(rules);
	const rows = (
		await db
			.prepare("SELECT * FROM blocks WHERE owner=?")
			.bind(owner)
			.all<Mapping>()
	).results;
	if (
		rows.length &&
		!links.some((l) => l.sources.length) &&
		!(await db
			.prepare(
				"SELECT owner FROM sync_state WHERE owner=? AND last_success IS NOT NULL",
			)
			.bind(owner)
			.first())
	) {
		throw new SyncError(
			"初回は同期元と同期先を設定してください。引き継いだ予定は変更されていません。",
		);
	}
	const access = new Map<string, string>(),
		observed = new Map<string, Map<string, EventItem>>();
	const entries: Entry[] = [];
	for (const a of accounts) {
		if (
			!links.some((l) => l.sources.includes(a.id) || l.target === a.id) &&
			!rows.some((b) => b.target === a.id)
		)
			continue;
		try {
			const refresh_token = await unseal(
				env.TOKEN_KEY,
				owner + ":" + a.id,
				a.ciphertext,
			);
			const { access_token } = await token(env, {
				grant_type: "refresh_token",
				refresh_token,
			});
			access.set(a.id, access_token);
			const events = new Map<string, EventItem>();
			observed.set(a.id, events);
			entries.push(...(await readEntries(access_token, a.id, now, events)));
		} catch (cause) {
			throw new SyncError(
				a.email + " の取得に失敗しました。再試行または再連携してください。",
				{ cause },
			);
		}
	}
	// An empty or partially imported D1 must never duplicate another environment's blocks.
	const connected = new Set(accounts.map((a) => a.id));
	const markers = new Map(
		rows.map((b) => [JSON.stringify([b.target, b.remote]), b.marker]),
	);
	for (const b of rows) {
		if (!connected.has(b.source) || !connected.has(b.target))
			throw new SyncError(
				"同期記録に含まれるGoogleアカウントをすべて再連携してください。",
			);
	}
	for (const { target } of links) {
		for (const item of observed.get(target)?.values() ?? []) {
			const marker = item.extendedProperties?.private?.chobitcal;
			if (marker && markers.get(JSON.stringify([target, item.id])) !== marker)
				throw new SyncError(
					"同期先に管理情報が一致しない同期予定があります。重複を防ぐため、同期を停止しました。元の環境の同期記録を確認してください。",
				);
		}
	}
	const mapped = new Map(rows.map((b) => [key(b), b]));
	// Preserve legacy copies beyond the window unless their route was explicitly removed
	// or their source moved back into the active window.
	const activeKeys = new Set(plan(rules, entries, [], now, true).next.map(key));
	const existing: Block[] = [],
		stale: Mapping[] = [];
	const versions = new Map<string, string>();
	const relevant = rows.filter(
		(b) =>
			b.start < syncUntil(now) ||
			activeKeys.has(key(b)) ||
			!links.some((l) => l.target === b.target && l.sources.includes(b.source)),
	);
	const missing = new Map<string, string[]>();
	for (const b of relevant) {
		if (observed.get(b.target)?.has(b.remote) || (b.end <= now && !b.pending))
			continue;
		const ids = missing.get(b.target) ?? [];
		ids.push(b.remote);
		missing.set(b.target, ids);
	}
	for (const [target, ids] of missing) {
		const accessToken = access.get(target);
		if (!accessToken) throw new SyncError("連携情報を確認してください。");
		for (const [id, item] of await lookupMany(accessToken, ids))
			observed.get(target)!.set(id, item);
	}
	for (const b of relevant) {
		const item = observed.get(b.target)?.get(b.remote);
		if (!item) {
			stale.push(b);
			continue;
		}
		if (
			item.id !== b.remote ||
			item.extendedProperties?.private?.chobitcal !== b.marker ||
			!item.etag ||
			item.recurringEventId ||
			item.attendees?.length ||
			item.attendeesOmitted
		)
			throw new SyncError(
				"生成予定の管理情報が一致しないため、同期を中止しました。",
			);
		const start = Date.parse(item.start?.dateTime ?? ""),
			end = Date.parse(item.end?.dateTime ?? "");
		if (!Number.isFinite(start) || !(end > start))
			throw new SyncError("生成予定の日時を確認してください。");
		versions.set(key(b), item.etag);
		// Legacy copies have no hash and were always written as 予定あり.
		// Comparing private metadata keeps source summaries out of Calendar API reads.
		const previousHash = item.extendedProperties.private.chobitcalTitleHash;
		const titleChanged =
			previousHash === undefined
				? blockTitle !== defaultBlockTitle
				: previousHash !== titleHash;
		const changed =
			titleChanged ||
			item.visibility !== "private" ||
			item.transparency === "transparent" ||
			item.reminders?.useDefault !== false ||
			item.reminders.overrides?.length;
		existing.push({
			source: b.source,
			target: b.target,
			event: b.event,
			start: changed ? -1 : start,
			end,
		});
	}
	const diff = plan(rules, entries, existing, now, true);
	const targets = accounts.filter(
		(a) =>
			links.some((l) => l.target === a.id) ||
			rows.some((b) => b.target === a.id),
	);
	const counts = targets.map((a) => {
		const n = (list: Block[]) => list.filter((b) => b.target === a.id).length;
		return {
			id: a.id,
			count: n(diff.next),
			create: n(diff.create),
			update: n(diff.update),
			remove: n(diff.remove),
		};
	});
	const fingerprint = await digest(
		JSON.stringify([
			owner,
			savedTitle,
			blockTitle,
			rules,
			...[diff.create, diff.update, diff.remove].map((list) =>
				list
					.map((b) =>
						JSON.stringify([key(b), b.start, b.end, versions.get(key(b))]),
					)
					.sort(),
			),
		]),
	);
	return {
		blockTitle,
		titleHash,
		accounts,
		rules,
		access,
		counts,
		fingerprint,
		diff,
		mapped,
		versions,
		stale,
		now,
	};
}

type Approval = {
	rules: Rule[];
	fingerprint: string;
	automatic: boolean;
	blockTitle?: string;
};
type Job = {
	id: string;
	owner: string;
	automatic: number;
	total: number | null;
	done: number;
	result: string | null;
	updated: number;
};
type Task = Block & Write;
const chunkSize = 20;
const failed =
	"同期を完了できませんでした。件数を再確認して再試行してください。";
const getJob = (env: Env, id: string) =>
	env.DB.prepare("SELECT * FROM sync_jobs WHERE id=?").bind(id).first<Job>();

function finish(env: Env, job: Job, error?: string) {
	const db = env.DB;
	return [
		error
			? db
					.prepare("UPDATE sync_state SET last_result=? WHERE owner=?")
					.bind(error, job.owner)
			: db
					.prepare(
						"UPDATE sync_state SET enabled=?,last_success=?,last_result=? WHERE owner=?",
					)
					.bind(job.automatic, Date.now(), job.result, job.owner),
		db.prepare("DELETE FROM sync_jobs WHERE id=?").bind(job.id),
	];
}

// Store the exact approved changes. A continuation never recomputes the plan
// or expands the set of approved deletions.
async function prepareJob(
	env: Env,
	job: Job,
	guard: () => Promise<void>,
	approval?: Approval,
) {
	const { owner, id } = job,
		db = env.DB;
	const s = await snapshot(env, owner, approval?.rules, approval?.blockTitle);
	if (approval && s.fingerprint !== approval.fingerprint)
		throw new SyncError(conflict);
	const { diff } = s;
	const needed = new Set([
		...s.rules.filter((r) => r.target).map((r) => r.id),
		...diff.remove.map((b) => b.target),
	]);
	for (const a of s.accounts) {
		if (!needed.has(a.id)) continue;
		if (!a.writable)
			throw new SyncError(a.email + " の書き込みを許可してください。");
		if (!s.access.has(a.id))
			throw new SyncError("同期先の連携を確認してください。");
	}
	const statements = [];
	if (approval) {
		for (const r of s.rules)
			statements.push(
				db
					.prepare(
						"UPDATE accounts SET source=?,target=? WHERE owner=? AND id=?",
					)
					.bind(+r.source, +r.target, owner, r.id),
			);
		statements.push(
			db
				.prepare("UPDATE sync_state SET enabled=0,block_title=? WHERE owner=?")
				.bind(s.blockTitle, owner),
		);
	}
	const desired = new Set(diff.next.map(key));
	for (const row of s.stale) {
		if (!desired.has(key(row)))
			statements.push(
				db
					.prepare("DELETE FROM blocks WHERE owner=? AND target=? AND remote=?")
					.bind(owner, row.target, row.remote),
			);
	}
	for (const row of s.mapped.values()) {
		if (row.pending && s.versions.has(key(row)) && desired.has(key(row)))
			statements.push(
				db
					.prepare(
						"UPDATE blocks SET pending=0 WHERE owner=? AND remote=? AND target=?",
					)
					.bind(owner, row.remote, row.target),
			);
	}
	let cursor = 0;
	for (const [kind, method] of [
		["create", "POST"],
		["update", "PATCH"],
		["remove", "DELETE"],
	] as const) {
		const groups = new Map<string, Task[]>();
		for (const b of diff[kind]) {
			const old = s.mapped.get(key(b));
			const row =
				kind === "create" && !old?.pending
					? { remote: crypto.randomUUID().replaceAll("-", ""), marker: nonce() }
					: old;
			if (!row) throw Error("missing mapping");
			const tasks = groups.get(b.target) ?? [];
			tasks.push({
				...b,
				remote: row.remote,
				marker: row.marker,
				method,
				etag: s.versions.get(key(b)),
			});
			groups.set(b.target, tasks);
		}
		for (const tasks of groups.values()) {
			for (let i = 0; i < tasks.length; i += chunkSize) {
				const chunk = tasks.slice(i, i + chunkSize);
				statements.push(
					db
						.prepare(
							"INSERT INTO sync_chunks(job,cursor,payload) VALUES(?,?,?)",
						)
						.bind(id, cursor, JSON.stringify(chunk)),
				);
				cursor += chunk.length;
			}
		}
	}
	job.result =
		"作成 " +
		diff.create.length +
		"件・更新 " +
		diff.update.length +
		"件・削除 " +
		diff.remove.length +
		"件";
	job.total = cursor;
	if (!cursor) statements.push(...finish(env, job));
	else if (approval)
		statements.unshift(
			db
				.prepare(
					"INSERT INTO sync_jobs(id,owner,automatic,total,result,updated) VALUES(?,?,?,?,?,?)",
				)
				.bind(id, owner, job.automatic, cursor, job.result, Date.now()),
		);
	else
		statements.push(
			db
				.prepare("UPDATE sync_jobs SET total=?,result=?,updated=? WHERE id=?")
				.bind(cursor, job.result, Date.now(), id),
		);
	await guard();
	await db.batch(statements);
}

async function dispatch(env: Env, ticket: Ticket) {
	try {
		await env.SYNC_QUEUE.send(ticket);
	} catch {
		// The scheduled sweep recovers the committed cursor even if delivery is uncertain.
		console.error("sync_dispatch_failed");
	}
}

export async function execute(env: Env, owner: string, approval: Approval) {
	if (env.SYNC_MODE === "preview")
		throw new SyncError("プレビューのみ利用できます。");
	const job: Job = {
		id: nonce(),
		owner,
		automatic: +approval.automatic,
		total: null,
		done: 0,
		result: null,
		updated: Date.now(),
	};
	try {
		await locked(env, owner, (guard) => prepareJob(env, job, guard, approval));
	} catch (error) {
		report(error, 0);
		throw error;
	}
	if (job.total) await dispatch(env, { id: job.id, cursor: 0 });
	return {
		total: job.total,
		done: 0,
		enabled: !job.total && !!job.automatic,
		message: job.result,
	};
}

async function applyChunk(env: Env, job: Job, guard: () => Promise<void>) {
	const { owner, id, done } = job,
		db = env.DB;
	const chunk = await db
		.prepare("SELECT payload FROM sync_chunks WHERE job=? AND cursor=?")
		.bind(id, done)
		.first<{ payload: string }>();
	if (!chunk) throw Error("missing chunk");
	const tasks: Task[] = JSON.parse(chunk.payload);
	const target = tasks[0].target;
	const account = await db
		.prepare(
			"SELECT ciphertext,block_title FROM accounts JOIN sync_state USING(owner) WHERE owner=? AND accounts.id=? AND writable=1",
		)
		.bind(owner, target)
		.first<{ ciphertext: string; block_title: string }>();
	if (!account) throw new SyncError("同期先の書き込み権限を確認してください。");
	const refresh_token = await unseal(
		env.TOKEN_KEY,
		owner + ":" + target,
		account.ciphertext,
	);
	const { access_token } = await token(env, {
		grant_type: "refresh_token",
		refresh_token,
	});
	await guard();
	if (tasks[0].method === "POST") {
		await db.batch(
			tasks.map((b) =>
				db
					.prepare(
						`INSERT INTO blocks(owner,source,event,target,remote,marker,start,end) VALUES(?,?,?,?,?,?,?,?)
 ON CONFLICT(owner,source,event,target) DO UPDATE SET remote=excluded.remote,marker=excluded.marker,start=excluded.start,end=excluded.end,pending=1`,
					)
					.bind(
						owner,
						b.source,
						b.event,
						target,
						b.remote,
						b.marker,
						b.start,
						b.end,
					),
			),
		);
	}
	await writeBlocks(
		access_token,
		tasks,
		account.block_title,
		await digest(account.block_title),
	);
	await guard();
	job.done += tasks.length;
	const updates = tasks.map((b) =>
		b.method === "DELETE"
			? db
					.prepare("DELETE FROM blocks WHERE owner=? AND target=? AND remote=?")
					.bind(owner, target, b.remote)
			: db
					.prepare(
						"UPDATE blocks SET pending=0,start=?,end=? WHERE owner=? AND target=? AND remote=?",
					)
					.bind(b.start, b.end, owner, target, b.remote),
	);
	if (job.done === job.total) updates.push(...finish(env, job));
	else
		updates.push(
			db
				.prepare("DELETE FROM sync_chunks WHERE job=? AND cursor=?")
				.bind(id, done),
			db
				.prepare("UPDATE sync_jobs SET done=?,updated=? WHERE id=?")
				.bind(job.done, Date.now(), id),
		);
	await db.batch(updates);
}

function report(error: unknown, attempt: number) {
	const cause = error instanceof SyncError ? error.cause : error;
	if (error instanceof SyncError && !cause && attempt === 0) return;
	// Avoid exposing Google response bodies, account details, or SQL parameters.
	let reason = "validation";
	if (cause instanceof GoogleFailure) reason = cause.message;
	else if (cause instanceof Error) {
		reason = cause.name;
		if (/too many subrequests/i.test(cause.message))
			reason = "subrequest_limit";
		else if (cause.message.startsWith("D1_")) reason = "database";
	}
	console.error("sync_failed", { attempt, reason });
}

export async function consume(env: Env, ticket: Ticket, attempt: number) {
	if (env.SYNC_MODE === "preview") return;
	const initial = await getJob(env, ticket.id);
	if (!initial || initial.done !== ticket.cursor) return;
	const next = await locked(
		env,
		initial.owner,
		async (guard) => {
			const job = await getJob(env, ticket.id);
			if (!job || job.done !== ticket.cursor) return;
			try {
				if (Date.now() - job.updated > 30 * 60000)
					throw new SyncError(
						"同期の再開期限を過ぎました。もう一度件数を確認してください。",
					);
				if (job.total === null) await prepareJob(env, job, guard);
				else await applyChunk(env, job, guard);
				if (job.done !== job.total) return { id: job.id, cursor: job.done };
			} catch (error) {
				report(error, attempt);
				if (attempt < 4 && (!(error instanceof SyncError) || error.cause))
					throw error;
				await guard();
				await env.DB.batch(
					finish(env, job, error instanceof SyncError ? error.message : failed),
				);
				throw new SyncError(
					error instanceof SyncError ? error.message : failed,
				);
			}
		},
		initial.id,
	);
	if (next) await dispatch(env, next);
}

export async function queue(batch: MessageBatch<Ticket>, env: Env) {
	for (const message of batch.messages) {
		try {
			await consume(env, message.body, message.attempts);
			message.ack();
		} catch {
			// Busy lease, transient Google/D1 failure, or an already finalized job.
			if (await getJob(env, message.body.id))
				message.retry({
					delaySeconds: Math.min(90, 5 * 2 ** message.attempts),
				});
			else message.ack();
		}
	}
}

export async function scheduled(_: unknown, env: Env) {
	if (env.SYNC_MODE === "preview") return;
	const now = Date.now(),
		db = env.DB;
	// Recover missed sends and interrupted consumers. One active job per owner.
	const stale = await db
		.prepare("SELECT id,done AS cursor FROM sync_jobs WHERE updated<?")
		.bind(now - 120000)
		.all<Ticket>();
	const created = await db
		.prepare(
			`INSERT OR IGNORE INTO sync_jobs(id,owner,automatic,updated)
 SELECT lower(hex(randomblob(16))),owner,1,? FROM sync_state WHERE enabled=1 AND expires<=?
 RETURNING id,done AS cursor`,
		)
		.bind(now, now)
		.all<Ticket>();
	const tickets = [...stale.results, ...created.results];
	for (let i = 0; i < tickets.length; i += 100)
		await env.SYNC_QUEUE.sendBatch(
			tickets.slice(i, i + 100).map((body) => ({ body })),
		);
}
