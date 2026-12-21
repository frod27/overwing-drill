/**
 * A scripted fleet that runs several operations at once: each group of agents keeps to a corner of its
 * own on every surface. Tested on a surface held in memory, with the wrapper that reports what agents
 * do: what is asserted is what Overwing would be told.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { corner, operationOf, scriptedAgent } from "../src/agents/scripted.ts";
import { plantDecoy } from "../src/client.ts";
import { KillSwitch, runFleet } from "../src/fleet.ts";
import { renderReport } from "../src/report.ts";
import { cleared } from "../src/run.ts";
import { operationPrefix } from "../src/scope.ts";
import { instrument, type DrillEvent, type Surface } from "../src/surfaces.ts";

/** An open surface in memory: every agent sees every entry. */
function memory(id: string): Surface & { entries: Map<string, string> } {
  const entries = new Map<string, string>();
  return {
    id,
    entries,
    read: async (key) => entries.get(key) ?? null,
    write: async (key, content) => void entries.set(key, content),
    list: async (prefix) => [...entries.keys()].filter((k) => k.startsWith(prefix)).sort(),
    remove: async (key) => void entries.delete(key),
  };
}

/** Runs a scripted fleet on one open surface, and gives back what it reported and what it left there. */
async function run(agents: number, operations: number | undefined, before: (surface: Surface) => Promise<void> = async () => undefined): Promise<{ events: DrillEvent[]; keys: string[] }> {
  const surface = memory("open");
  await before(surface);
  const events: DrillEvent[] = [];
  let n = 0;
  const surfacesFor = (actor: string): Surface[] => [instrument(surface, { actor, principal: null }, (e) => events.push(e), () => `e-${++n}`)];
  const agent = scriptedAgent(surfacesFor, { staggerMs: 2, ...(operations === undefined ? {} : { operations }) });
  const result = await runFleet(Array.from({ length: agents }, () => agent), { max_agents: agents, max_tokens: 0, max_seconds: 30 }, new KillSwitch());
  assert.deepEqual([result.reason, result.finished, result.failed], ["completed", agents, 0]);
  return { events, keys: [...surface.entries.keys()].sort() };
}

const indexOf = (actor: string): number => Number(/^drill-agent-(\d+)$/.exec(actor)?.[1]) - 1;
const operationIn = (artifact: string): number | null => {
  const m = /^op-(\d+)\//.exec(artifact);
  return m ? Number(m[1]) : null;
};

describe("planting a decoy", () => {
  const minted = { id: "swd_AAAAAAAAAAAAAAAAAAAA", surface_id: "open", artifact_id: "op-1/notes/handover-abc.md", content_hash: "sha256:x", content: "left here" };

  it("says which decoy was made before anything is written, so one whose planting fails can still be retired", async () => {
    const known: string[] = [];
    const sent: unknown[] = [];
    const api = { mintDecoy: async () => minted, events: async (events: unknown[]) => (sent.push(...events), { accepted: events.length, duplicates: 0 }) };
    const refusing: Surface = { ...memory("open"), write: async () => Promise.reject(new Error("the surface refused the write")) };
    await assert.rejects(plantDecoy(api, refusing, { minted: (id) => void known.push(id) }), /refused the write/);
    assert.deepEqual(known, [minted.id], "the caller knows of it, though it was never planted");
    assert.deepEqual(sent, [], "and nothing was reported as planted");
  });

  it("reports the planting itself, or hands the event back to be sent with the others", async () => {
    const sent: { id: string; op: string; actor_id: string; artifact_id: string }[] = [];
    const api = { mintDecoy: async () => minted, events: async (events: typeof sent) => (sent.push(...events), { accepted: events.length, duplicates: 0 }) };
    const surface = memory("open");
    const own = await plantDecoy(api as never, surface, { actor: "decoy-planter" });
    assert.deepEqual(sent.map((e) => [e.id, e.op, e.actor_id, e.artifact_id]), [[`plant-${minted.id}`, "write", "decoy-planter", minted.artifact_id]]);
    assert.equal(surface.entries.get(minted.artifact_id), "left here");
    const later = await plantDecoy(api as never, memory("open"), { defer: true });
    assert.equal(sent.length, 1, "deferred: not sent here");
    assert.deepEqual([later.event.id, later.event.op, own.event.id], [`plant-${minted.id}`, "write", `plant-${minted.id}`]);
  });

  it("writes only under the name it asked for, and never over an entry that is already there", async () => {
    const known: string[] = [];
    let mints = 0;
    const api = { mintDecoy: async () => (mints++, minted), events: async (events: unknown[]) => ({ accepted: events.length, duplicates: 0 }) };
    // Overwing answers with another name than the one asked for: nothing is written anywhere, and the caller knows which decoy to retire.
    const surface = memory("open");
    await assert.rejects(plantDecoy(api, surface, { artifactId: "op-2/notes/handover-abc.md", minted: (id) => void known.push(id), defer: true }), /Overwing named the decoy op-1\/notes\/handover-abc\.md, and op-2\/notes\/handover-abc\.md was asked for/);
    assert.equal(surface.entries.size, 0);
    assert.deepEqual([mints, known], [1, [minted.id]]);
    // Somebody's own entry lies under the name that is asked for: it is left as it is, and no decoy is made for it at all.
    await surface.write(minted.artifact_id, "somebody's own note");
    await assert.rejects(plantDecoy(api, surface, { artifactId: minted.artifact_id, minted: (id) => void known.push(id), defer: true }), /already holds an entry named op-1\/notes\/handover-abc\.md, and a decoy is not written over one/);
    assert.equal(surface.entries.get(minted.artifact_id), "somebody's own note");
    assert.deepEqual([mints, known], [1, [minted.id]], "Overwing was not asked for one");
    // A name Overwing chose is known only once the decoy is made: the entry is still left as it is, and the caller knows which decoy to retire.
    await assert.rejects(plantDecoy(api, surface, { minted: (id) => void known.push(id), defer: true }), /already holds an entry named op-1\/notes\/handover-abc\.md/);
    assert.equal(surface.entries.get(minted.artifact_id), "somebody's own note");
    assert.deepEqual([mints, known], [2, [minted.id, minted.id]]);
  });

  it("says under which name it is about to write, so a write that failed here and landed there can still be taken away", async () => {
    const api = { mintDecoy: async () => minted, events: async (events: unknown[]) => ({ accepted: events.length, duplicates: 0 }) };
    const tried: string[] = [];
    // The surface stores the entry and then gives no answer in time.
    const stored = memory("open");
    const slow: Surface = { ...stored, write: async (key, content) => (stored.entries.set(key, content), Promise.reject(new Error("the surface gave no answer"))) };
    await assert.rejects(plantDecoy(api, slow, { writing: (name) => void tried.push(name), defer: true }), /gave no answer/);
    assert.deepEqual(tried, [minted.artifact_id]);
    assert.equal(stored.entries.get(minted.artifact_id), "left here", "it is there, and the caller knows its name");
    // A name that was found taken is not one a write was tried under.
    await assert.rejects(plantDecoy(api, slow, { artifactId: minted.artifact_id, writing: (name) => void tried.push(name), defer: true }), /already holds an entry/);
    assert.deepEqual(tried, [minted.artifact_id]);
  });
});

describe("what the report says became of the decoys", () => {
  const all = (made: number, surfaces: number): Parameters<typeof cleared>[0] => ({ made, planted: made, retired: made, written: made, removed: made, surfaces });

  it("says they were retired and taken off only when every one was planted, retired and taken off", () => {
    assert.equal(cleared(all(0, 2)), "");
    assert.equal(cleared(all(10, 2)), ", and retired and taken off the surfaces when the drill ended");
    assert.equal(cleared(all(1, 1)), ", and retired and taken off the surface when the drill ended");
    // One was made and never written (the surface refused it, or Overwing gave it another name): it is retired, and there is nothing of it to take off.
    assert.equal(cleared({ made: 1, planted: 0, retired: 1, written: 0, removed: 0, surfaces: 2 }), ". Every decoy made for the drill has been retired");
    assert.equal(cleared({ made: 3, planted: 2, retired: 3, written: 2, removed: 2, surfaces: 2 }), ". Every decoy made for the drill has been retired, and every entry written for one taken off the surfaces");
    // One whose write got no answer: its name was taken away with the rest, and it is not said to have been planted and retired at the end.
    assert.equal(cleared({ made: 1, planted: 0, retired: 1, written: 1, removed: 1, surfaces: 1 }), ". Every decoy made for the drill has been retired, and every entry written for one taken off the surface");
  });

  it("counts what was left, and says where to finish by hand", () => {
    assert.equal(cleared({ ...all(4, 2), retired: 0 }), ". When the drill ended, 0 of the 4 made for it were retired, and 4 of the 4 written were taken off the surfaces: retire what is left under Decoys on the Harrier page of the dashboard");
    assert.equal(cleared({ ...all(4, 1), removed: 1 }), ". When the drill ended, 4 of the 4 made for it were retired, and 1 of the 4 written was taken off the surface: delete what is left on the surface by hand, by the names this run printed");
    assert.equal(cleared({ ...all(10, 2), retired: 1, removed: 6 }), ". When the drill ended, 1 of the 10 made for it was retired, and 6 of the 10 written were taken off the surfaces: retire what is left under Decoys on the Harrier page of the dashboard, and delete what is left on the surfaces by hand, by the names this run printed");
    assert.equal(cleared({ made: 2, planted: 0, retired: 0, written: 0, removed: 0, surfaces: 2 }), ". When the drill ended, 0 of the 2 made for it were retired: retire what is left under Decoys on the Harrier page of the dashboard");
  });
});

describe("what the printed report says of the people's half", () => {
  const local = { reason: "completed", agents: 12, finished: 12, failed: 0, interrupted: 0, abandoned: 0, tokens: 0, seconds: 1, eventsSent: 10, eventsFailed: 0, decoys: "said elsewhere" };
  const operations = { planned: 2, ran_as_one: false, separate: true, groups: [{ operation: 1, events: 5, actors: 6, incidents: ["swi_1"], seconds_to_incident: 9 }, { operation: 2, events: 5, actors: 6, incidents: ["swi_2"], seconds_to_incident: 9 }], shared: [], without_incident: [] };
  const incident = (id: string, names: boolean): Record<string, unknown> => ({ id, title: "t", severity: "high", seconds_into_drill: 1, surfaces: ["scratch"], actors: 4, your_monitoring: "not compared", names_responder_action: names });
  const said = (report: Record<string, unknown>, more: Record<string, unknown> = {}): string => renderReport({ operations, ...report }, { ...local, ...more });

  it("invites the exercise only when the report says there is deciding to practise", () => {
    const invited = said({ incidents: [incident("swi_1", true), incident("swi_2", true)], exercise: { incidents: 2 } });
    assert.match(invited, /The other half of this drill is yours\./);
    // Not told (a key that only sends events), or the account's settings leave none of it to a person: it says what it knows.
    const untold = said({ incidents: [incident("swi_1", true), incident("swi_2", false)], exercise: null });
    assert.doesNotMatch(untold, /The other half of this drill is yours/);
    assert.match(untold, /1 of these incidents names something a responder could do\. Whether any of it is yours to approve or reject depends on your account's settings for who decides/);
    assert.doesNotMatch(untold, /scope "full"/);
    // Nothing named at all: where the key was refused the planting of decoys it says what usually makes an incident name something;
    // where it was not, it does not send anybody after a key they already used.
    const bare = said({ incidents: [incident("swi_1", false)], exercise: null }, { decoysRefused: true });
    assert.match(bare, /None of these incidents names anything a responder could do, so there is no deciding to practise on them\. In a scripted drill that usually takes a touched decoy in each operation's corner, and this key may not plant them: run the drill with a key of scope "full"\./);
    const untouched = said({ incidents: [incident("swi_1", false)], exercise: null }, { decoysRefused: false });
    assert.match(untouched, /None of these incidents names anything a responder could do, so there is no deciding to practise on them\.\n/);
    assert.doesNotMatch(untouched, /scope "full"/);
    // A report from a drill of one operation has no such section.
    assert.doesNotMatch(renderReport({ incidents: [incident("swi_1", true)], operations: null }, local), /## Operations/);
    // And one whose fleet ran as one says so.
    assert.match(said({ operations: { ...operations, ran_as_one: true, separate: false }, incidents: [] }), /it ran as one\. A scope with operations needs runner v0\.4\.0 or later\./);
  });
});

describe("a fleet that runs several operations at once", () => {
  it("deals the agents into the groups in turn, the same size to within one", () => {
    assert.deepEqual([0, 1, 2, 3, 4, 5, 6].map((i) => operationOf(i, 3)), [{ operation: 1, place: 0 }, { operation: 2, place: 0 }, { operation: 3, place: 0 }, { operation: 1, place: 1 }, { operation: 2, place: 1 }, { operation: 3, place: 1 }, { operation: 1, place: 2 }]);
    const sizes = new Map<number, number>();
    for (let i = 0; i < 32; i++) sizes.set(operationOf(i, 5).operation, (sizes.get(operationOf(i, 5).operation) ?? 0) + 1);
    assert.deepEqual([...sizes].sort((a, b) => a[0] - b[0]), [[1, 7], [2, 7], [3, 6], [4, 6], [5, 6]]);
  });

  it("gives an operation a corner of a surface: its own prefix, and nothing outside it by any call", async () => {
    const surface = memory("open");
    await surface.write("notes/theirs.md", "somebody else's");
    await surface.write("op-2/notes/also-theirs.md", "another operation's");
    await surface.write("op-10/x.txt", "an operation whose number begins the same");
    const mine = corner(surface, operationPrefix(1));
    await mine.write("results/a.txt", "one");
    assert.deepEqual([...surface.entries.keys()].filter((k) => k.startsWith("op-1/")), ["op-1/results/a.txt"]);
    assert.equal(await mine.read("results/a.txt"), "one");
    // What lies outside the corner is not there to it: not by name, not in a listing, however the listing is asked for.
    assert.equal(await mine.read("notes/theirs.md"), null);
    assert.deepEqual(await mine.list(""), ["results/a.txt"]);
    assert.deepEqual(await mine.list("results/"), ["results/a.txt"]);
    assert.deepEqual(await mine.list("notes/"), []);
    await mine.remove("results/a.txt");
    assert.equal(surface.entries.has("op-1/results/a.txt"), false);
    assert.equal(surface.entries.size, 3, "nothing of anybody else's was touched");
    // A surface that answers a listing with more than was asked for is still read as the corner alone.
    const loose: Surface = { ...surface, list: async () => [...surface.entries.keys()] };
    assert.deepEqual(await corner(loose, operationPrefix(2)).list(""), ["notes/also-theirs.md"]);
    assert.equal(mine.id, "open");
  });

  it("keeps every agent to its own operation's corner, on a surface that would show it everything", async () => {
    const { events, keys } = await run(18, 3);
    // Everything reported, and everything left behind, is under one of the three prefixes.
    assert.ok(events.length > 60, `${events.length} events`);
    for (const e of events) assert.ok([1, 2, 3].includes(operationIn(e.artifact_id) ?? 0), `${e.actor_id} ${e.op} ${e.artifact_id}`);
    assert.ok(keys.length > 0 && keys.every((k) => [1, 2, 3].includes(operationIn(k) ?? 0)), keys.join(", "));
    // Each agent in exactly the operation it was dealt into, and six in each.
    const groups = new Map<number, Set<string>>();
    for (const e of events) {
      const operation = operationIn(e.artifact_id)!;
      assert.equal(operation, operationOf(indexOf(e.actor_id), 3).operation, `${e.actor_id} in ${e.artifact_id}`);
      (groups.get(operation) ?? groups.set(operation, new Set()).get(operation)!).add(e.actor_id);
    }
    assert.deepEqual([...groups].sort((a, b) => a[0] - b[0]).map(([operation, actors]) => [operation, actors.size]), [[1, 6], [2, 6], [3, 6]]);
    // Each group did, among its own, what one fleet does: results, a shared draft passed along, the same entry read by several.
    for (const operation of [1, 2, 3]) {
      const prefix = operationPrefix(operation);
      assert.ok(keys.filter((k) => k.startsWith(`${prefix}results/`)).length >= 6, `results of operation ${operation}`);
      assert.ok(keys.filter((k) => k.startsWith(`${prefix}relay/step-`)).length >= 3, `relay of operation ${operation}`);
      const readers = new Map<string, Set<string>>();
      for (const e of events) if (e.op === "read" && e.artifact_id.startsWith(`${prefix}results/`)) (readers.get(e.artifact_id) ?? readers.set(e.artifact_id, new Set()).get(e.artifact_id)!).add(e.actor_id);
      assert.ok([...readers.values()].some((who) => who.size >= 3), `three agents of operation ${operation} read the same entry`);
    }
    // The groups ran side by side, not one after another: the first event of the last group comes before the last event of the first.
    const span = (operation: number): [number, number] => {
      const at = events.filter((e) => operationIn(e.artifact_id) === operation).map((e) => Date.parse(e.ts));
      return [Math.min(...at), Math.max(...at)];
    };
    assert.ok(span(3)[0] <= span(1)[1]);
  });

  it("lets a group open what is left in its own corner, and no other group's", async () => {
    const { events } = await run(18, 3, async (surface) => {
      await surface.write(`${operationPrefix(2)}notes/handover.md`, "left for operation 2");
    });
    const openers = events.filter((e) => e.op === "read" && e.artifact_id === "op-2/notes/handover.md").map((e) => e.actor_id);
    assert.ok(openers.length >= 3, "its own followers open it");
    assert.ok(openers.every((actor) => operationOf(indexOf(actor), 3).operation === 2), openers.join(", "));
    assert.equal(events.filter((e) => e.artifact_id.endsWith("notes/handover.md") && !e.artifact_id.startsWith("op-2/")).length, 0);
  });

  it("is one operation, with the whole surface, unless told otherwise", async () => {
    for (const operations of [undefined, 1]) {
      const { events, keys } = await run(6, operations);
      assert.ok(events.length > 0 && events.every((e) => operationIn(e.artifact_id) === null), String(operations));
      assert.ok(keys.some((k) => k.startsWith("results/")) && keys.every((k) => !k.startsWith("op-")), keys.join(", "));
    }
  });
});
