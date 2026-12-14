import type { D1Database } from "@cloudflare/workers-types";
import {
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
	lookup,
	writeBlock,
} from "./google.ts";

type Env = Secrets & { DB: D1Database; SYNC_MODE?: string };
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
) {
	const db = env.DB,
		lease = nonce();
	const lock = await db
		.prepare(`INSERT INTO sync_state(owner,admin,lease,expires) VALUES(?,?,?,?)
 ON CONFLICT(owner) DO UPDATE SET lease=excluded.lease,expires=excluded.expires
 WHERE expires<=? RETURNING owner`)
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

export async function snapshot(env: Env, owner: string, input?: Rule[]) {
	const db = env.DB,
		now = Date.now();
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
		} catch {
			throw new SyncError(
				a.email + " の取得に失敗しました。再試行または再連携してください。",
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
					"同期先に管理情報が一致しない「予定あり」があります。重複を防ぐため、同期を停止しました。元の環境の同期記録を確認してください。",
				);
		}
	}
	const mapped = new Map(rows.map((b) => [key(b), b]));
	const existing: Block[] = [],
		stale: Mapping[] = [];
	const versions = new Map<string, string>();
	for (const b of rows) {
		const accessToken = access.get(b.target);
		if (!accessToken) throw new SyncError("連携情報を確認してください。");
		if (b.end <= now && !b.pending && !observed.get(b.target)?.has(b.remote)) {
			stale.push(b);
			continue;
		}
		const item =
			observed.get(b.target)?.get(b.remote) ??
			(await lookup(accessToken, b.remote));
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
		const changed =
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

export async function execute(
	env: Env,
	owner: string,
	approval?: { rules: Rule[]; fingerprint: string; automatic: boolean },
) {
	return locked(env, owner, async (guard) => {
		const db = env.DB;
		if (
			!approval &&
			!(await db
				.prepare("SELECT owner FROM sync_state WHERE owner=? AND enabled=1")
				.bind(owner)
				.first())
		)
			return;
		try {
			const s = await snapshot(env, owner, approval?.rules);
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
			await guard();
			if (approval)
				await db.batch([
					...s.rules.map((r) =>
						db
							.prepare(
								"UPDATE accounts SET source=?,target=? WHERE owner=? AND id=?",
							)
							.bind(+r.source, +r.target, owner, r.id),
					),
					db
						.prepare("UPDATE sync_state SET enabled=0 WHERE owner=?")
						.bind(owner),
				]);
			const forget = (b: Mapping) =>
				db
					.prepare("DELETE FROM blocks WHERE owner=? AND target=? AND remote=?")
					.bind(owner, b.target, b.remote);
			const desired = new Map(diff.next.map((b) => [key(b), b]));
			for (const row of s.stale) {
				if (!desired.has(key(row))) await forget(row).run();
			}
			for (const [kind, method] of [
				["create", "POST"],
				["update", "PATCH"],
				["remove", "DELETE"],
			] as const) {
				for (const b of diff[kind]) {
					await guard();
					const old = s.mapped.get(key(b));
					let row = old;
					if (kind === "create") {
						// Reserve before contacting Google. A retry reuses the ID until creation is confirmed.
						if (!old?.pending) {
							row = {
								...b,
								remote: crypto.randomUUID().replaceAll("-", ""),
								marker: nonce(),
								pending: 1,
							};
							await db
								.prepare(`INSERT INTO blocks(owner,source,event,target,remote,marker,start,end) VALUES(?,?,?,?,?,?,?,?)
     ON CONFLICT(owner,source,event,target) DO UPDATE SET remote=excluded.remote,marker=excluded.marker,start=excluded.start,end=excluded.end,pending=1`)
								.bind(
									owner,
									b.source,
									b.event,
									b.target,
									row.remote,
									row.marker,
									b.start,
									b.end,
								)
								.run();
						}
					}
					if (!row) throw Error("missing mapping");
					await writeBlock(
						s.access.get(b.target)!,
						method,
						{ ...row, ...b },
						s.versions.get(key(b)),
					);
					if (kind === "remove") await forget(row).run();
					else
						await db
							.prepare(
								"UPDATE blocks SET pending=0,start=?,end=? WHERE owner=? AND target=? AND remote=?",
							)
							.bind(b.start, b.end, owner, b.target, row.remote)
							.run();
				}
			}
			for (const row of s.mapped.values()) {
				if (row.pending && s.versions.has(key(row)) && desired.has(key(row)))
					await db
						.prepare(
							"UPDATE blocks SET pending=0 WHERE owner=? AND remote=? AND target=?",
						)
						.bind(owner, row.remote, row.target)
						.run();
			}
			await guard();
			const message =
				"作成 " +
				diff.create.length +
				"件・更新 " +
				diff.update.length +
				"件・削除 " +
				diff.remove.length +
				"件";
			const enabled = approval ? approval.automatic : true;
			await db
				.prepare(
					"UPDATE sync_state SET enabled=?,last_success=?,last_result=? WHERE owner=?",
				)
				.bind(+enabled, Date.now(), message, owner)
				.run();
			return { message, enabled };
		} catch (e) {
			const error =
				e instanceof SyncError
					? e.message
					: "同期を完了できませんでした。件数を再確認して再試行してください。";
			await db
				.prepare("UPDATE sync_state SET last_result=? WHERE owner=?")
				.bind(error, owner)
				.run();
			throw new SyncError(error);
		}
	});
}
export async function scheduled(_: unknown, env: Env) {
	if (env.SYNC_MODE === "preview") return;
	const owners = await env.DB.prepare(
		"SELECT owner FROM sync_state WHERE enabled=?",
	)
		.bind(1)
		.all<{ owner: string }>();
	let failure: unknown;
	for (const { owner } of owners.results) {
		try {
			await execute(env, owner);
		} catch (error) {
			failure ??= error;
		}
	}
	if (failure) throw failure;
}
