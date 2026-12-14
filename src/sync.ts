export const syncDays = 30;
export const syncUntil = (now: number) => now + syncDays * 86400000;
export const defaultBlockTitle = "予定あり";
export const blockTitleLimit = 60;

export type Rule = { id: string; source: boolean; target: boolean };
export type Entry = {
	calendar: string;
	id: string;
	start: number;
	end: number;
	allDay?: boolean;
	free?: boolean;
	declined?: boolean;
	cancelled?: boolean;
	generated?: boolean;
};
export type Block = Pick<Entry, "start" | "end"> & {
	source: string;
	event: string;
	target: string;
};

export function routes(rules: Rule[]) {
	return rules
		.filter((r) => r.target)
		.map((target) => ({
			target: target.id,
			sources: rules
				.filter((r) => r.source && r.id !== target.id)
				.map((r) => r.id),
		}));
}

export function key(b: Block) {
	return JSON.stringify([b.source, b.event, b.target]);
}

// Only complete snapshots may authorize deletes. Existing blocks must be verified by the adapter.
export function plan(
	rules: Rule[],
	entries: Entry[],
	existing: Block[],
	now: number,
	complete: boolean,
) {
	if (!complete) throw new Error("カレンダーの取得が完了していません");
	const until = syncUntil(now);
	const active = entries.filter(
		(e) =>
			!e.generated &&
			!e.cancelled &&
			!e.declined &&
			!e.free &&
			!e.allDay &&
			e.end > now &&
			e.start < until &&
			e.start < e.end,
	);
	const desired = new Map<string, Block>();
	for (const { target, sources } of routes(rules)) {
		for (const e of active) {
			if (!sources.includes(e.calendar)) continue;
			const b = {
				source: e.calendar,
				event: e.id,
				target,
				start: e.start,
				end: e.end,
			};
			desired.set(key(b), b);
		}
	}
	const create: Block[] = [],
		update: Block[] = [],
		remove: Block[] = [];
	const previous = new Map(existing.map((b) => [key(b), b]));
	for (const [id, b] of desired) {
		const old = previous.get(id);
		if (!old) create.push(b);
		else if (old.start !== b.start || old.end !== b.end) update.push(b);
	}
	const history = existing.filter((b) => !desired.has(key(b)) && b.end <= now);
	for (const b of existing)
		if (b.end > now && !desired.has(key(b))) remove.push(b);
	return { create, update, remove, next: [...history, ...desired.values()] };
}
