import {
	createEffect,
	createMemo,
	createSignal,
	For,
	Show,
	Loading,
} from "solid-js";
import { syncDays, routes, type Rule } from "./sync";
import * as Dialog from "@kobalte/core/dialog";
import * as Check from "@kobalte/core/checkbox";

type Account = Rule & { email: string; writable: boolean };
type Status = {
	configured: boolean;
	authenticated: boolean;
	email?: string;
	accounts?: Account[];
	sync?: SyncStatus;
	previewOnly?: boolean;
	missingAccounts?: number;
	imported?: { total: number };
	error?: string;
};
type SyncStatus = {
	done: number | null;
	total: number | null;
	automatic: number | null;
	enabled: number;
	last_result: string | null;
	last_success: number | null;
};
type Count = {
	id: string;
	count: number;
	create: number;
	update: number;
	remove: number;
};
async function request<T>(path: string, body?: unknown): Promise<T> {
	const response = await fetch(
		"/api/" + path,
		body
			? {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify(body),
				}
			: {},
	);
	const result = await response.json();
	if (!response.ok && result.configured !== false)
		throw Error(result.error || "処理に失敗しました。");
	return result;
}

export function Google() {
	const status = createMemo(() =>
		request<Status>("status").catch((): Status => ({
			configured: false,
			authenticated: false,
			error: "接続できません。ページを再読み込みしてください。",
		})),
	);
	return (
		<>
			<header>
				<div class="wrap bar">
					<div class="brand">
						chobit<span>cal</span>
					</div>
					<Loading fallback={null}>
						<Show when={status().authenticated}>
							<form class="session" action="/api/logout" method="post">
								<small>{status().email}</small>
								<button class="plain">ログアウト</button>
							</form>
						</Show>
					</Loading>
				</div>
			</header>
			<main class="wrap">
				<Show when={new URLSearchParams(location.search).has("cleanup")}>
					<p role="alert">
						解除する前に、同期元・同期先を外して同期し、「予定あり」を削除してください。
					</p>
				</Show>
				<Show when={new URLSearchParams(location.search).has("error")}>
					<p role="alert">
						連携できませんでした。Googleの権限をご確認ください。
					</p>
				</Show>
				<Loading fallback={<p>確認中…</p>}>
					<Show
						when={status().configured}
						fallback={
							<section>
								<h2>接続設定が必要です</h2>
								<p>
									{status().error ??
										"Google OAuthの認証情報を設定してください。手順はREADMEにあります。"}
								</p>
							</section>
						}
					>
						<Show
							when={status().authenticated}
							fallback={
								<section class="welcome">
									<h1>Googleカレンダーを同期</h1>
									<p>
										予定の詳細は伏せて、ほかのカレンダーに
										<br class="mobile-break" />
										「予定あり」だけを共有します。
									</p>
									<form action="/api/login" method="post">
										<button class="primary">Googleでログイン</button>
									</form>
								</section>
							}
						>
							<Connected
								email={status().email!}
								imported={status().imported?.total ?? 0}
								previewOnly={!!status().previewOnly}
								missingAccounts={status().missingAccounts ?? 0}
								accounts={status().accounts ?? []}
								sync={status().sync}
							/>
						</Show>
					</Show>
				</Loading>
				<footer>
					<a href="https://nanabit.dev/">株式会社nanabit</a>
					<a href="/privacy">プライバシーポリシー</a>
				</footer>
			</main>
		</>
	);
}

function Connected(props: {
	email: string;
	accounts: Account[];
	sync?: SyncStatus;
	imported: number;
	previewOnly: boolean;
	missingAccounts: number;
}) {
	const draftKey = "chobitcal.writeGrant:" + props.email;
	const saved = props.accounts.map(({ id, source, target }) => ({
		id,
		source,
		target,
	}));
	function restoreDraft() {
		try {
			const raw = sessionStorage.getItem(draftKey);
			if (!raw) return saved;
			sessionStorage.removeItem(draftKey);
			const draft = JSON.parse(raw);
			if (
				Date.now() - draft.time < 600000 &&
				JSON.stringify(saved) === draft.base &&
				Array.isArray(draft.rules) &&
				draft.rules.length === saved.length &&
				saved.every(
					(r, i) =>
						draft.rules[i]?.id === r.id &&
						typeof draft.rules[i].source === "boolean" &&
						typeof draft.rules[i].target === "boolean",
				)
			)
				return draft.rules as Rule[];
		} catch {
			/* OAuth also works without browser storage. */
		}
		return saved;
	}
	const [rules, setRules] = createSignal<Rule[]>(restoreDraft());
	const [review, setReview] = createSignal(false);
	function rememberDraft() {
		try {
			sessionStorage.setItem(
				draftKey,
				JSON.stringify({
					time: Date.now(),
					base: JSON.stringify(saved),
					rules: rules(),
				}),
			);
		} catch {
			/* Keep the server-side settings. */
		}
	}
	const [counts, setCounts] = createSignal<Count[]>([]);
	const [pending, setPending] = createSignal(false);
	const [running, setRunning] = createSignal(props.sync?.done != null);
	const busy = () => pending() || running();
	const [message, setMessage] = createSignal("");
	const needsAccount = () =>
		props.accounts.length < 2 || props.missingAccounts > 0;
	const [confirmed, setConfirmed] = createSignal("");
	const [enabled, setEnabled] = createSignal(!!props.sync?.enabled);
	const [automatic, setAutomatic] = createSignal(
		!props.previewOnly && !!(props.sync?.automatic ?? props.sync?.enabled),
	);
	const [last, setLast] = createSignal(props.sync?.last_success);
	const progress = (done: number, total: number | null) =>
		total === null ? "同期の準備中…" : "同期中 " + done + " / " + total + " 件";
	createEffect(running, (active) => {
		if (!active) return;
		let cancelled = false;
		let timer: ReturnType<typeof setTimeout>;
		async function poll() {
			try {
				const { sync } = await request<Status>("progress");
				if (cancelled) return;
				if (!sync) throw Error();
				if (sync.done === null) {
					setRunning(false);
					setEnabled(!!sync.enabled);
					setLast(sync.last_success);
					setMessage(sync.last_result ?? "同期が終了しました。");
					return;
				}
				setMessage(progress(sync.done, sync.total));
			} catch {
				if (cancelled) return;
				setMessage("進捗を取得できませんでした。再接続しています…");
			}
			timer = setTimeout(poll, 2500);
		}
		void poll();
		return () => {
			cancelled = true;
			clearTimeout(timer);
		};
	});
	const email = (id: string) => props.accounts.find((a) => a.id === id)?.email;
	const links = createMemo(() => routes(rules()));
	const missing = createMemo(() =>
		props.accounts.filter(
			(a) =>
				!a.writable &&
				(rules().some((r) => r.id === a.id && r.target) ||
					counts().some((n) => n.id === a.id && n.remove > 0)),
		),
	);
	const canWrite = () => missing().length === 0;
	const canApply = () =>
		!!confirmed() && canWrite() && (counts().length > 0 || enabled());
	async function reviewSync() {
		if (busy()) return;
		if (!canWrite() || canApply()) setReview(true);
		else await run("preview", true);
	}
	async function run(
		operation: "preview" | "pause" | "sync" | "settings",
		openReview = false,
	) {
		if (busy()) return;
		if (operation === "sync") {
			if (!canApply()) return;
			setReview(false);
		}
		setPending(true);
		setMessage("");
		try {
			if (operation === "preview") {
				setConfirmed("");
				setCounts([]);
				const data = await request<{ counts: Count[]; fingerprint: string }>(
					"preview",
					rules(),
				);
				setCounts(data.counts);
				setConfirmed(data.fingerprint);
				if (openReview && (data.counts.length || enabled())) setReview(true);
				else if (!data.counts.length) setMessage("同期先を選んでください。");
			} else if (operation === "pause") {
				await request("pause", {});
				setEnabled(false);
				setAutomatic(false);
				setMessage("自動同期を停止しました。登録済みの予定は残ります。");
			} else if (operation === "settings") {
				await request("settings", rules());
				setMessage("設定を保存しました。カレンダーへの書き込みはありません。");
			} else {
				const data = await request<{
					message: string;
					enabled: boolean;
					total: number;
				}>("sync", {
					rules: rules(),
					fingerprint: confirmed(),
					automatic: automatic(),
				});
				setEnabled(data.enabled);
				if (data.total) {
					setMessage(progress(0, data.total));
					setRunning(true);
				} else {
					setMessage("同期しました。" + data.message);
					setLast(Date.now());
				}
				setCounts([]);
				setConfirmed("");
			}
		} catch (e) {
			setConfirmed("");
			setCounts([]);
			setMessage(e instanceof Error ? e.message : "再試行してください。");
			if (operation === "sync") {
				const current = await request<Status>("status").catch(() => null);
				if (current) {
					setEnabled(!!current.sync?.enabled);
					setRunning(current.sync?.done != null);
				}
			}
		} finally {
			setPending(false);
		}
	}

	return (
		<>
			<section>
				<div class="bar heading">
					<h1>カレンダー</h1>
					<form method="post" action="/api/connect">
						<button class={needsAccount() ? "primary" : ""} disabled={busy()}>
							Googleアカウントを追加
						</button>
					</form>
				</div>
				<Show when={props.previewOnly}>
					<p class="environment">
						プレビュー専用　
						<a href="https://chobitcal.nanabit.dev/">本番を開く</a>
					</p>
				</Show>
				<Show
					when={props.missingAccounts > 0}
					fallback={
						<Show when={needsAccount()}>
							<p>
								{props.accounts.length
									? "もう1つアカウントを追加してください。"
									: "同期するGoogleアカウントを2つ追加してください。"}
							</p>
						</Show>
					}
				>
					<p>
						同期記録 {props.imported} 件を引き継ぐため、あと{" "}
						{props.missingAccounts} 件を再連携してください。
					</p>
				</Show>
				<Show when={props.accounts.length > 0}>
					<table class="connected">
						<thead>
							<tr>
								<th>アカウント</th>
								<th>同期元</th>
								<th>同期先</th>
								<th aria-label="操作" />
							</tr>
						</thead>
						<tbody>
							<For each={props.accounts}>
								{(a, i) => (
									<tr>
										<td>
											{a.email}
											<form
												action="/api/connect"
												method="post"
												onSubmit={rememberDraft}
											>
												<input type="hidden" name="write" value={a.id} />
												<button class="grant" disabled={busy()}>
													{a.writable
														? "書き込み許可済み・再連携"
														: "書き込みを許可"}
												</button>
											</form>
										</td>
										<For each={["source", "target"] as const}>
											{(k) => (
												<td>
													<Check.Root
														class="box"
														disabled={busy()}
														checked={rules()[i()][k]}
														onChange={(value) => {
															setRules((prev) =>
																prev.map((r) =>
																	r.id === a.id ? { ...r, [k]: value } : r,
																),
															);
															setCounts([]);
															setConfirmed("");
															setMessage("");
														}}
													>
														<Check.Input
															aria-label={
																a.email +
																(k === "source" ? " 同期元" : " 同期先")
															}
														/>
														<Check.Control class="control">
															<Check.Indicator>✓</Check.Indicator>
														</Check.Control>
													</Check.Root>
												</td>
											)}
										</For>
										<td>
											<form
												action="/api/disconnect"
												method="post"
												onSubmit={(e) => {
													if (!confirm(a.email + " の連携情報を削除しますか？"))
														e.preventDefault();
												}}
											>
												<input type="hidden" name="id" value={a.id} />
												<button disabled={busy()} class="plain">
													解除
												</button>
											</form>
										</td>
									</tr>
								)}
							</For>
						</tbody>
					</table>
				</Show>
				<details class="help">
					<summary>同期の仕組みとアクセス権</summary>
					<p>
						同期元の予定を、同期先に非公開の「予定あり」として登録します。双方向に同期するには、両方のアカウントで同期元と同期先にチェックします。
					</p>
					<p>
						Googleの権限は所有する全カレンダーに及びます。同期するのはメインカレンダーだけです。書き込みは同期先で許可してください。
					</p>
				</details>
			</section>
			<Show when={!needsAccount() || enabled() || !!last()}>
				<section>
					<div class="bar">
						<h2>同期プレビュー</h2>
						<small>今後{syncDays}日間</small>
					</div>
					<div class="sync-meta">
						<Show when={!props.previewOnly}>
							<span>自動同期 {enabled() ? "オン（5分ごと）" : "オフ"}</span>
							<Show when={enabled()}>
								<button
									class="plain"
									onClick={() => run("pause")}
									disabled={busy()}
								>
									一時停止
								</button>
							</Show>
						</Show>
						<Show when={last()}>
							{(ts) => (
								<span>
									最終同期{" "}
									{new Date(ts()).toLocaleString("ja-JP", {
										month: "numeric",
										day: "numeric",
										hour: "2-digit",
										minute: "2-digit",
									})}
								</span>
							)}
						</Show>
					</div>
					<Show
						when={
							!running() &&
							!message() &&
							last() === props.sync?.last_success &&
							props.sync?.last_result
						}
					>
						<p>{props.sync?.last_result}</p>
					</Show>
					<Show when={!props.missingAccounts}>
						<For
							each={[
								...links(),
								...counts()
									.filter((n) => !links().some((l) => l.target === n.id))
									.map((n) => ({ target: n.id, sources: [] as string[] })),
							]}
							fallback={<p>同期元と同期先を選んでください。</p>}
						>
							{(link) => (
								<div class="preview">
									<strong>同期先　{email(link.target)}</strong>
									<p>同期元　{link.sources.map(email).join("、") || "なし"}</p>
									<Show when={counts().find((row) => row.id === link.target)}>
										{(row) => (
											<p>
												作成 {row().create} 件　更新 {row().update} 件　削除{" "}
												{row().remove} 件
											</p>
										)}
									</Show>
								</div>
							)}
						</For>
						<div class="sync-controls">
							<Show when={!props.previewOnly}>
								<label class="auto">
									<input
										type="checkbox"
										checked={automatic()}
										disabled={busy()}
										onChange={(e) => setAutomatic(e.currentTarget.checked)}
									/>
									同期後も5分ごとに自動同期
								</label>
							</Show>
							<div class="actions">
								<button disabled={busy()} onClick={() => run("preview")}>
									件数を確認
								</button>
								<Show
									when={
										!!confirmed() && !enabled() && !last() && !props.imported
									}
								>
									<button disabled={busy()} onClick={() => run("settings")}>
										設定を保存
									</button>
								</Show>
								<Show when={!props.previewOnly}>
									<button
										class="primary"
										disabled={busy()}
										onClick={reviewSync}
									>
										{automatic() && !enabled()
											? "自動同期を開始"
											: "今すぐ同期"}
									</button>
								</Show>
							</div>
						</div>
					</Show>
					<Dialog.Root open={review()} onOpenChange={setReview}>
						<Dialog.Portal>
							<Dialog.Overlay class="overlay" />
							<Dialog.Content class="modal">
								<Dialog.Title>
									{canWrite() ? "同期内容の確認" : "同期先の書き込み許可"}
								</Dialog.Title>
								<Show
									when={canWrite()}
									fallback={
										<>
											<Dialog.Description>
												Googleで下のアカウントを選んでください。許可だけでは同期は始まりません。
											</Dialog.Description>
											<For each={missing()}>
												{(a) => (
													<form
														class="preview"
														action="/api/connect"
														method="post"
														onSubmit={rememberDraft}
													>
														<input type="hidden" name="write" value={a.id} />
														<strong>{a.email}</strong>
														<button class="grant-write">書き込みを許可</button>
													</form>
												)}
											</For>
										</>
									}
								>
									<Dialog.Description>
										今後{syncDays}日間の「予定あり」を変更します。
									</Dialog.Description>
									<For each={counts()}>
										{(row) => (
											<div class="preview">
												<strong>{email(row.id)}</strong>
												<p>
													作成 {row.create} 件　更新 {row.update} 件　削除{" "}
													{row.remove} 件
												</p>
											</div>
										)}
									</For>
									<Show when={automatic() || enabled()}>
										<p>
											{automatic()
												? "以降は5分ごとに自動同期します。"
												: "同期後に自動同期を停止します。"}
										</p>
									</Show>
								</Show>
								<div class="actions">
									<Dialog.CloseButton
										aria-label={canWrite() ? "キャンセル" : "閉じる"}
									>
										{canWrite() ? "キャンセル" : "閉じる"}
									</Dialog.CloseButton>
									<Show when={canApply()}>
										<button class="primary" onClick={() => run("sync")}>
											同期を実行
										</button>
									</Show>
								</div>
							</Dialog.Content>
						</Dialog.Portal>
					</Dialog.Root>
					<p role="status">{pending() ? "処理中…" : message()}</p>
					<Show when={running()}>
						<small>画面を閉じても同期は続きます。</small>
					</Show>
				</section>
			</Show>
		</>
	);
}
