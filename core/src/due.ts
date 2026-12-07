// Due agenda: matters that reached their due time are handled in one turn per identity, not one turn each.
// The server's matter.due events only say "look now"; what is due comes from the matter list, so a matter the
// server did not wake for (its daily limit) is still picked up by the scheduled check. Contract: ../../PROTOCOL.md
import { MATTER_ID } from "./matter.ts";

/** A matter in a due turn: what the prompt names and what the turn covers. */
export interface DueMatter {
	id: string;
	title: string;
	/** Unix seconds; the due value the turn covers (a later due wakes again). */
	due: number;
	/** Whom the matter waits on (the first wait), "" when nobody. Due turns group by it. */
	who: string;
}

/** A matter as GET /api/matters lists it (only the fields used here). */
interface Listed {
	id?: unknown;
	title?: unknown;
	state?: unknown;
	due?: unknown;
	updated_at?: unknown;
	waits?: Array<{ who?: unknown }>;
}

export const DUE_TIMES = {
	/** After a matter.due event, wait this long so matters due at the same time land in one turn. */
	gatherMs: 2 * 60_000,
	/** At least this long between the starts of two due turns of one identity; dues in between join the next one. */
	gapMs: 10 * 60_000,
	/** Matters per turn; the rest get the next turn right after. */
	max: 12,
};

const str = (v: unknown) => (typeof v === "string" ? v : "");

async function list(base: string, token: string, client: string, query: string, signal: AbortSignal): Promise<Listed[]> {
	// A server that never answers must not hold up the scheduled check of mail.
	const res = await fetch(`${base}/api/matters?${query}`, { headers: { Authorization: `Bearer ${token}`, "X-Wake-Client": client }, signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]) });
	if (!res.ok) throw new Error(`HTTP ${res.status}`);
	const body = (await res.json()) as { matters?: Listed[] };
	return Array.isArray(body.matters) ? body.matters : [];
}

/**
 * Matters past their due time that wake this identity, as the server's matter.due does: the owner's, except
 * delivered ones, which wake the requester. Throws when the server cannot be read.
 */
export async function overdue(base: string, token: string, agent: string, client: string, signal: AbortSignal): Promise<Array<DueMatter & { updated: number }>> {
	const a = encodeURIComponent(agent);
	const [owned, delivered] = await Promise.all([
		list(base, token, client, `scope=all&owner=${a}&overdue=1&limit=500`, signal),
		list(base, token, client, `scope=all&requester=${a}&state=delivered&overdue=1&limit=500`, signal),
	]);
	const out = new Map<string, DueMatter & { updated: number }>();
	for (const m of [...owned.filter((m) => m.state !== "delivered"), ...delivered]) {
		const id = str(m.id);
		if (!MATTER_ID.test(id) || typeof m.due !== "number" || !Number.isSafeInteger(m.due)) continue;
		const who = Array.isArray(m.waits) ? str(m.waits.find((w) => str(w?.who))?.who) : "";
		out.set(id, { id, title: str(m.title), due: m.due, who, updated: typeof m.updated_at === "number" ? m.updated_at : 0 });
	}
	return [...out.values()];
}

/**
 * What the next due turn covers. A matter is left out when a turn already covered its current due value
 * (`handled`), or when it was changed at or after that due time (handled in some other conversation). Grouped by
 * whom they wait on, the group with the oldest due first, oldest first within a group; at most `max`.
 */
export function pickDue(all: Array<DueMatter & { updated: number }>, handled: Record<string, number>, max: number): { take: DueMatter[]; more: boolean } {
	const open = all.filter((m) => handled[m.id] !== m.due && m.updated < m.due);
	const first = new Map<string, number>();
	for (const m of open) first.set(m.who, Math.min(first.get(m.who) ?? Infinity, m.due));
	open.sort((a, b) => first.get(a.who)! - first.get(b.who)! || a.who.localeCompare(b.who) || a.due - b.due || a.id.localeCompare(b.id));
	return { take: open.slice(0, max).map(({ updated: _, ...m }) => m), more: open.length > max };
}

/** Forget handled dues of matters no longer overdue (closed, or given a new due): the map stays small. */
export function pruneHandled(handled: Record<string, number>, all: DueMatter[]): void {
	const now = new Map(all.map((m) => [m.id, m.due]));
	for (const id of Object.keys(handled)) if (now.get(id) !== handled[id]) delete handled[id];
}

/** The fixed texts of a due turn (prompts/wake.md); each plugin passes its generated copy. */
export interface DueTexts {
	matter_due_batch: string;
	matter_due_group: string;
	matter_due_nobody: string;
}

/**
 * The first lines of a due turn for two or more matters: the fixed line, then one line per group of whom they wait
 * on. `who` is server data: control characters become spaces, at most 40 characters. undefined: an odd matter id.
 */
export function duePrompt(matters: DueMatter[], t: DueTexts): string | undefined {
	if (!matters.every((m) => MATTER_ID.test(m.id))) return undefined;
	const groups = new Map<string, string[]>();
	for (const m of matters) {
		const who = m.who.replace(/[\p{Cc}\p{Cf}\u2028\u2029]+/gu, " ").replace(/\s+/g, " ").trim().slice(0, 40);
		groups.set(who, [...(groups.get(who) ?? []), m.id]);
	}
	const fill = (s: string, vars: Record<string, string>) => s.replace(/\{(\w+)\}/g, (k, n) => vars[n] ?? k);
	const lines = [fill(t.matter_due_batch, { count: String(matters.length), matters: matters.map((m) => m.id).join(", ") })];
	for (const [who, ids] of groups) lines.push(who ? fill(t.matter_due_group, { who, matters: ids.join(", ") }) : fill(t.matter_due_nobody, { matters: ids.join(", ") }));
	return lines.join("\n");
}
