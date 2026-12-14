import {
	createEffect,
	createMemo,
	createSignal,
	For,
	Show,
	Loading,
} from "solid-js";
import {
	syncDays,
	defaultBlockTitle,
	blockTitleLimit,
	routes,
	type Rule,
} from "./sync";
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
	block_title: string;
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
			<a class="skip" href="#main">
				本文へ移動
			</a>
			<header>
				<div class="wrap bar">
					<div class="brand" role="img" aria-label="chobitcal">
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
			<main class="wrap" id="main" tabindex="-1">
				<Show when={new URLSearchParams(location.search).has("cleanup")}>
					<p role="alert">
						解除する前に、同期元・同期先を外して同期し、生成した予定を削除してください。
					</p>
				</Show>
				<Show when={new URLSearchParams(location.search).has("error")}>
					<p role="alert">
						連携できませんでした。Googleの権限をご確認ください。
					</p>
				</Show>
				<Loading fallback={<p role="status">接続を確認中…</p>}>
					<Show
						when={status().configured}
						fallback={
							<section>
								<h1>
									{status().error
										? "接続できませんでした"
										: "接続設定が必要です"}
								</h1>
								<p>
									{status().error ??
										"Google OAuthの認証情報を設定してください。手順はREADMEにあります。"}
								</p>
								<Show when={status().error}>
									<button class="retry" onClick={() => location.reload()}>
										再読み込み
									</button>
								</Show>
							</section>
						}
					>
						<Show
							keyed
							when={status().authenticated && status()}
							fallback={
								<section class="welcome">
									<h1>Googleカレンダーを同期</h1>
									<p>
										予定の詳細は伏せたまま、
										<br class="mobile-break" />
										予定のある時間だけを共有します。
									</p>
									<figure class="example" aria-label="同期の例">
										<div>
											<strong>仕事用</strong>
											<span>
												チーム定例<small>10:00 – 11:00</small>
											</span>
										</div>
										<span class="arrow" aria-hidden="true"></span>
										<div>
											<strong>個人用</strong>
											<span>
												予定あり<small>10:00 – 11:00</small>
											</span>
										</div>
									</figure>
									<form action="/api/login" method="post">
										<button class="primary" aria-describedby="login-note">
											Googleでログイン
										</button>
										<small id="login-note">
											ログインだけで予定を読み取ることはありません。
										</small>
									</form>
								</section>
							}
						>
							{(session) => (
								<Connected
									email={session.email!}
									imported={session.imported?.total ?? 0}
									previewOnly={!!session.previewOnly}
									missingAccounts={session.missingAccounts ?? 0}
									accounts={session.accounts ?? []}
									sync={session.sync}
								/>
							)}
						</Show>
					</Show>
				</Loading>
			</main>
			<footer class="wrap">
				<a href="https://nanabit.dev/">株式会社nanabit</a>
				<a href="/privacy">プライバシーポリシー</a>
			</footer>
		</>
	);
}

function ChangeCounts(props: { row: Count }) {
	return (
		<p class="counts">
			<span>作成 {props.row.create} 件</span>
			<span>更新 {props.row.update} 件</span>
			<span>削除 {props.row.remove} 件</span>
		</p>
	);
}

function SyncCheckbox(props: {
	label: string;
	account?: string;
	checked: boolean;
	disabled: boolean;
	onChange: (checked: boolean) => void;
}) {
	return (
		<Check.Root
			class="box"
			disabled={props.disabled}
			checked={props.checked}
			onChange={props.onChange}
		>
			<Check.Input
				aria-label={
					props.account ? props.account + " " + props.label : props.label
				}
			/>
			<Check.Control class="control">
				<Check.Indicator>
					<svg
						viewBox="0 0 16 16"
						aria-hidden="true"
						width="16"
						height="16"
						fill="none"
						stroke="currentColor"
						stroke-width="2.2"
						stroke-linecap="round"
						stroke-linejoin="round"
					>
						<path d="m3 8 3.25 3.25L13 4.5" />
					</svg>
				</Check.Indicator>
			</Check.Control>
			<span
				aria-hidden="true"
				class={props.account ? "mobile-label" : undefined}
			>
				{props.label}
			</span>
		</Check.Root>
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
	const savedTitle = props.sync?.block_title ?? defaultBlockTitle;
	function restoreDraft() {
		try {
			const raw = sessionStorage.getItem(draftKey);
			if (!raw) return;
			sessionStorage.removeItem(draftKey);
			const draft = JSON.parse(raw);
			if (
				Date.now() - draft.time < 600000 &&
				JSON.stringify(saved) === draft.base &&
				draft.baseTitle === savedTitle &&
				typeof draft.title === "string" &&
				draft.title.length <= blockTitleLimit &&
				Array.isArray(draft.rules) &&
				draft.rules.length === saved.length &&
				saved.every(
					(r, i) =>
						draft.rules[i]?.id === r.id &&
						typeof draft.rules[i].source === "boolean" &&
						typeof draft.rules[i].target === "boolean",
				)
			)
				return { rules: draft.rules as Rule[], title: draft.title as string };
		} catch {
			/* OAuth also works without browser storage. */
		}
	}
	const draft = restoreDraft();
	const [rules, setRules] = createSignal<Rule[]>(draft?.rules ?? saved);
	const [title, setTitle] = createSignal(draft?.title ?? savedTitle);
	const blockTitle = () => title().trim() || defaultBlockTitle;
	const payload = () => ({ rules: rules(), blockTitle: blockTitle() });
	function editTitle(value: string) {
		setTitle(value);
		setCounts([]);
		setConfirmed("");
		setMessage("");
	}
	const [review, setReview] = createSignal(false);
	function rememberDraft() {
		try {
			sessionStorage.setItem(
				draftKey,
				JSON.stringify({
					time: Date.now(),
					base: JSON.stringify(saved),
					baseTitle: savedTitle,
					title: title(),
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
	let syncMeta: HTMLDivElement | undefined;
	const [pausing, setPausing] = createSignal(false);
	const [failed, setFailed] = createSignal(false);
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
	let reviewButton: HTMLButtonElement | undefined;
	const needsDirection = () =>
		!enabled() && !last() && !links().some((link) => link.sources.length);
	async function reviewSync() {
		if (busy() || needsDirection()) return;
		if (!canWrite() || canApply()) setReview(true);
		else await run("preview", true);
	}
	async function run(
		operation: "preview" | "pause" | "sync" | "settings",
		openReview = false,
	) {
		if (busy() || (operation === "preview" && needsDirection())) return;
		if (operation === "sync") {
			if (!canApply()) return;
			setReview(false);
		}
		setPausing(operation === "pause");
		setFailed(false);
		setPending(true);
		setMessage("");
		try {
			if (operation === "preview") {
				setConfirmed("");
				setCounts([]);
				const data = await request<{ counts: Count[]; fingerprint: string }>(
					"preview",
					payload(),
				);
				setCounts(data.counts);
				setConfirmed(data.fingerprint);
				if (openReview && (data.counts.length || enabled())) setReview(true);
				else if (!data.counts.length) setMessage("同期先を選んでください。");
				else
					setMessage(
						"件数を確認しました。作成 " +
							data.counts.reduce((sum, n) => sum + n.create, 0) +
							" 件、更新 " +
							data.counts.reduce((sum, n) => sum + n.update, 0) +
							" 件、削除 " +
							data.counts.reduce((sum, n) => sum + n.remove, 0) +
							" 件。",
					);
			} else if (operation === "pause") {
				await request("pause", {});
				if (syncMeta?.contains(document.activeElement)) syncMeta.focus();
				setEnabled(false);
				setAutomatic(false);
				setMessage("自動同期を停止しました。登録済みの予定は残ります。");
			} else if (operation === "settings") {
				await request("settings", payload());
				setMessage("設定を保存しました。カレンダーへの書き込みはありません。");
			} else {
				const data = await request<{
					message: string;
					enabled: boolean;
					total: number;
				}>("sync", {
					...payload(),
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
			setFailed(true);
			setMessage(
				e instanceof TypeError || e instanceof SyntaxError
					? "接続を確認して、もう一度お試しください。"
					: e instanceof Error
						? e.message
						: "再試行してください。",
			);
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
				<h1>カレンダー同期</h1>
				<div
					class="sync-meta"
					tabindex="-1"
					ref={(el) => {
						syncMeta = el;
					}}
				>
					<Show when={!props.previewOnly}>
						<span>自動同期 {enabled() ? "オン（5分ごと）" : "オフ"}</span>
						<Show when={enabled()}>
							<button
								class="plain"
								onClick={() => run("pause")}
								aria-disabled={busy() ? "true" : "false"}
							>
								一時停止
							</button>
						</Show>
					</Show>
					<Show when={last()}>
						{(ts) => (
							<span>
								最終成功{" "}
								{new Date(ts()).toLocaleString("ja-JP", {
									month: "numeric",
									day: "numeric",
									hour: "2-digit",
									minute: "2-digit",
									timeZone: "Asia/Tokyo",
								})}{" "}
								JST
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
					<p class="last-result">
						<span>前回の結果</span>
						{props.sync?.last_result}
					</p>
				</Show>
				<p role="alert">{pausing() && failed() ? message() : ""}</p>
				<p role="status">
					{!pausing() ? "" : pending() ? "処理中…" : failed() ? "" : message()}
				</p>
			</section>
			<section class="accounts">
				<div class="bar heading">
					<h2>連携アカウント</h2>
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
									? "あと1つアカウントを追加すると、同期方向を選べます。"
									: "まずはGoogleアカウントを2つ追加してください。追加だけでは同期は始まりません。"}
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
					<Show when={!needsAccount()}>
						<p class="direction">
							同期元の予定がある時間を、同期先に非公開で登録します。双方向なら両方にチェックします。
						</p>
					</Show>
					<table
						class="connected"
						aria-label="連携アカウントと同期方向"
						role="table"
					>
						<thead>
							<tr>
								<th scope="col">アカウント</th>
								<th scope="col">同期元</th>
								<th scope="col">同期先</th>
								<th scope="col">
									<span class="sr-only">操作</span>
								</th>
							</tr>
						</thead>
						<tbody>
							<For each={props.accounts}>
								{(a, i) => (
									<tr>
										<th scope="row">
											<strong>{a.email}</strong>
											<form
												action="/api/connect"
												method="post"
												onSubmit={rememberDraft}
											>
												<input type="hidden" name="write" value={a.id} />
												<span>
													{a.writable ? "書き込み可" : "読み取りのみ"}
												</span>
												<button
													class="grant"
													disabled={busy()}
													aria-label={
														(a.writable ? "再連携" : "書き込みを許可") +
														"　" +
														a.email
													}
												>
													{a.writable ? "再連携" : "書き込みを許可"}
												</button>
											</form>
										</th>
										<For each={["source", "target"] as const}>
											{(k) => (
												<td>
													<SyncCheckbox
														account={a.email}
														label={k === "source" ? "同期元" : "同期先"}
														disabled={busy() || needsAccount()}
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
													/>
												</td>
											)}
										</For>
										<td>
											<Dialog.Root>
												<Dialog.Trigger
													class="plain"
													disabled={busy()}
													aria-label={"解除　" + a.email}
												>
													解除
												</Dialog.Trigger>
												<Dialog.Portal>
													<Dialog.Overlay class="overlay" />
													<Dialog.Content class="modal">
														<Dialog.Title>連携を解除しますか？</Dialog.Title>
														<Dialog.Description>
															{a.email}{" "}
															の連携情報を削除します。同期した予定が残っている場合は、先に同期元と同期先のチェックを外して同期してください。
														</Dialog.Description>
														<form
															class="actions"
															action="/api/disconnect"
															method="post"
														>
															<input type="hidden" name="id" value={a.id} />
															<Dialog.CloseButton
																type="button"
																aria-label="キャンセル"
															>
																キャンセル
															</Dialog.CloseButton>
															<button
																class="danger"
																type="submit"
																disabled={busy()}
															>
																連携を解除
															</button>
														</form>
													</Dialog.Content>
												</Dialog.Portal>
											</Dialog.Root>
										</td>
									</tr>
								)}
							</For>
						</tbody>
					</table>
				</Show>
				<Show when={!needsAccount()}>
					<div class="block-title">
						<label for="block-title">同期する予定の件名</label>
						<input
							id="block-title"
							aria-describedby="title-hint"
							type="text"
							value={title()}
							maxlength={blockTitleLimit}
							disabled={busy()}
							placeholder={defaultBlockTitle}
							onInput={(e) => editTitle(e.currentTarget.value)}
							onBlur={() => setTitle(blockTitle())}
						/>
						<button
							type="button"
							class="plain"
							disabled={busy() || title() === defaultBlockTitle}
							onClick={() => editTitle(defaultBlockTitle)}
						>
							初期値に戻す
						</button>
					</div>
				</Show>
				<Show when={!needsAccount()}>
					<p id="title-hint">
						件名は全同期先で共通です。機密情報は入力しないでください。元の件名・説明・参加者は転記しません。
					</p>
				</Show>
				<details class="help">
					<summary>同期の仕組みとアクセス権</summary>
					<p>
						今後{syncDays}
						日間が対象です。終日予定、辞退した予定、空き時間として公開している予定は同期しません。
					</p>
					<p>
						Googleの権限は所有する全カレンダーに及びます。同期するのはメインカレンダーだけです。書き込みは同期先で許可してください。
					</p>
				</details>
			</section>
			<Show when={!needsAccount()}>
				<section>
					<div class="bar">
						<h2>同期プレビュー</h2>
						<small>今後{syncDays}日間</small>
					</div>
					<Show when={needsDirection()}>
						<p id="direction-needed">
							別々のアカウントで同期元と同期先を選んでください。
						</p>
					</Show>
					<For
						each={[
							...links(),
							...counts()
								.filter((n) => !links().some((l) => l.target === n.id))
								.map((n) => ({ target: n.id, sources: [] as string[] })),
						]}
						fallback={
							<Show when={!needsDirection()}>
								<p>
									同期先が選ばれていません。件数を確認すると、削除対象の予定がわかります。
								</p>
							</Show>
						}
					>
						{(link) => (
							<div class="preview">
								<div class="route">
									<span>同期先</span>
									<strong>{email(link.target)}</strong>
								</div>
								<div class="route">
									<span>同期元</span>
									<span>{link.sources.map(email).join("、") || "なし"}</span>
								</div>
								<Show when={counts().find((row) => row.id === link.target)}>
									{(row) => <ChangeCounts row={row()} />}
								</Show>
							</div>
						)}
					</For>
					<div class="sync-controls">
						<Show when={!props.previewOnly}>
							<SyncCheckbox
								label="同期後も5分ごとに自動同期"
								checked={automatic()}
								disabled={busy()}
								onChange={setAutomatic}
							/>
						</Show>
						<div class="actions">
							<button
								aria-disabled={busy() || needsDirection() ? "true" : "false"}
								aria-describedby={
									needsDirection() ? "direction-needed" : undefined
								}
								onClick={() => run("preview")}
							>
								件数を確認
							</button>
							<Show
								when={!!confirmed() && !enabled() && !last() && !props.imported}
							>
								<button disabled={busy()} onClick={() => run("settings")}>
									設定を保存
								</button>
							</Show>
							<Show when={!props.previewOnly}>
								<button
									class="primary"
									aria-disabled={busy() || needsDirection() ? "true" : "false"}
									aria-describedby={
										needsDirection() ? "direction-needed" : undefined
									}
									ref={(el) => {
										reviewButton = el;
									}}
									aria-haspopup="dialog"
									onClick={reviewSync}
								>
									{automatic() && !enabled()
										? "自動同期の確認"
										: "同期内容を確認"}
								</button>
							</Show>
						</div>
					</div>

					<Dialog.Root open={review()} onOpenChange={setReview}>
						<Dialog.Portal>
							<Dialog.Overlay class="overlay" />
							<Dialog.Content
								class="modal"
								onCloseAutoFocus={(event) => {
									event.preventDefault();
									reviewButton?.focus();
								}}
							>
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
														<button
															class="grant-write"
															aria-label={"書き込みを許可　" + a.email}
														>
															書き込みを許可
														</button>
													</form>
												)}
											</For>
										</>
									}
								>
									<Dialog.Description>
										今後{syncDays}日間 · 件名「{blockTitle()}」
									</Dialog.Description>
									<For each={counts()}>
										{(row) => (
											<div class="preview">
												<strong>{email(row.id)}</strong>
												<ChangeCounts row={row} />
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
					<p role="alert">{!pausing() && failed() ? message() : ""}</p>
					<p role="status">
						{pausing() ? "" : pending() ? "処理中…" : failed() ? "" : message()}
					</p>
					<Show when={running()}>
						<small>画面を閉じても同期は続きます。</small>
					</Show>
				</section>
			</Show>
		</>
	);
}
