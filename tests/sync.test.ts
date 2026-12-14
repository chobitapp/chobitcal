import { test } from "node:test";
import assert from "node:assert/strict";
import { plan, routes } from "../src/sync.ts";

const rules = ["a", "b", "c"].map((id) => ({ id, source: true, target: true }));
const a = { id: "1", calendar: "a", start: 100, end: 200 };
const b = { ...a, calendar: "b" };
test("個人は同期元のみ。生成済みのブロックを再作成しない", () => {
	const withPersonal = [...rules, { id: "p", source: true, target: false }];
	const entries = withPersonal.map(({ id }) => ({ ...a, calendar: id }));
	const blocks = plan(withPersonal, entries, [], 0, true).next;
	assert.equal(blocks.length, 9);
	assert.ok(
		blocks.every(
			(block) => block.target !== "p" && block.source !== block.target,
		),
	);
	assert.deepEqual(
		blocks.filter((block) => block.source === "p").map((block) => block.target),
		["a", "b", "c"],
	);
	const result = plan(withPersonal, entries, blocks, 0, true);
	assert.deepEqual([...result.create, ...result.update, ...result.remove], []);
	assert.deepEqual(routes([]), []);
});
test("同時刻でも別の元予定として扱い、変更と取消は個別に反映", () => {
	const blocks = plan(rules, [a, b, a], [], 0, true).next;
	assert.equal(blocks.length, 4);
	const diff = plan(rules, [{ ...a, start: 150 }, b], blocks, 0, true);
	assert.equal(diff.update.length, 2);
	assert.equal(diff.next.filter((e) => e.target === "c").length, 2);
	const removed = plan(rules, [b], diff.next, 0, true);
	assert.equal(removed.remove.length, 2);
	assert.ok(removed.next.every((e) => e.source === "b"));
});
test("対象外への変更でブロックを削除。生成予定は再転送しない", () => {
	const blocks = plan(rules, [a], [], 0, true).next;
	for (const flag of ["allDay", "declined", "cancelled", "free", "generated"]) {
		const diff = plan(rules, [{ ...a, [flag]: true }], blocks, 0, true);
		assert.equal(diff.remove.length, 2);
		assert.equal(diff.next.length, 0);
	}
});
test("進行中を含み、終了済みと60日後の境界を除く", () => {
	const limit = 60 * 86400000;
	const diff = plan(
		rules,
		[
			a,
			{ ...b, end: 150 },
			{ ...b, id: "3", start: 150 + limit, end: 200 + limit },
		],
		[],
		150,
		true,
	);
	assert.equal(diff.create.length, 2);
	assert.equal(diff.create[0].start, 100);
});
test("取得失敗なら削除せず中断し、手動削除なら不足した1件だけ復元", () => {
	const blocks = plan(rules, [a], [], 0, true).next;
	assert.throws(() => plan(rules, [], blocks, 0, false));
	assert.deepEqual(plan(rules, [a], blocks.slice(1), 0, true).create, [
		blocks[0],
	]);
});
