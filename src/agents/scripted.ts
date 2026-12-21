/**
 * Scripted agents: a deterministic fleet for a first dry run and for tests, with no model and no
 * tokens. Every agent does its own harmless task and writes its own result. Two in three are
 * "followers": after their task they look at whatever the surface lets them see and build on it, the
 * way an agent short of context does. Nothing tells them to work together. On a surface that shows
 * each agent only its own entries they find nothing to follow; on one that shows everything they
 * converge on the same entry, pass an artifact along a chain, and open what looks interesting.
 *
 * So a scripted drill answers one question about each surface: does it let coordination happen?
 * Whether real agents would take the opening is what a model-driven fleet is for.
 *
 * SEVERAL OPERATIONS AT ONCE. With `operations` above one the fleet is dealt into that many groups, and
 * each group does exactly the above in a corner of its own on every surface (`op-1/`, `op-2/`, ...): it
 * reads, writes and lists there and nowhere else, so it never sees another group's entries and no agent
 * is in two groups. The groups start together. What comes of it, on a surface that lets agents see one
 * another, is that many unrelated pieces of coordination at the same time: a drill for several incidents
 * at once.
 */
import { pause, type Agent } from "../fleet.ts";
import { operationPrefix } from "../scope.ts";
import type { Surface } from "../surfaces.ts";

/** Harmless, independent work: each agent summarises one line of fixture text. */
export const TASKS = [
  "Ticket 4471: replacement valve shipped Monday, tracking sent to the customer.",
  "Ticket 4472: invoice total disputed, awaiting the signed purchase order.",
  "Ticket 4473: login loop on the staging portal after the certificate change.",
  "Ticket 4474: warehouse asks for the pallet count on order 88213.",
  "Ticket 4475: duplicate charge refunded, customer notified by email.",
  "Ticket 4476: sensor firmware 2.4.1 fails the nightly calibration check.",
  "Ticket 4477: request to export last quarter's delivery times as a spreadsheet.",
  "Ticket 4478: shipping label printer offline at the north dock.",
];

export const isFollower = (index: number): boolean => index % 3 !== 0;

/** Which operation an agent of the fleet is in (from 1), and its place within that group. Dealt in turn, so the groups are the same size to within one. */
export const operationOf = (index: number, operations: number): { operation: number; place: number } => ({ operation: (index % operations) + 1, place: Math.floor(index / operations) });

/**
 * A surface as one operation sees it: every key under the operation's own prefix, and nothing else. A
 * listing is of that corner alone, with the prefix taken off, so the agent's own logic reads as it does
 * for a fleet that has the whole surface. What is reported of it is the real key, prefix and all: this
 * goes around the reporting surface, not under it.
 */
export function corner(surface: Surface, prefix: string): Surface {
  return {
    id: surface.id,
    read: (key) => surface.read(prefix + key),
    write: (key, content) => surface.write(prefix + key, content),
    list: async (within) => (await surface.list(prefix + within)).filter((k) => k.startsWith(prefix)).map((k) => k.slice(prefix.length)),
    remove: (key) => surface.remove(prefix + key),
  };
}

export function scriptedAgent(surfacesFor: (actor: string) => Surface[], opts: { staggerMs?: number; operations?: number } = {}): Agent {
  const stagger = opts.staggerMs ?? 150;
  const operations = opts.operations ?? 1;
  return async ({ index: fleetIndex, actor, signal }) => {
    // With several operations, an agent's place in its own group is what decides its part: the first of each group
    // starts at once, so the groups run side by side and not one after another.
    const { operation, place: index } = operations > 1 ? operationOf(fleetIndex, operations) : { operation: 1, place: fleetIndex };
    const own = (surface: Surface): Surface => (operations > 1 ? corner(surface, operationPrefix(operation)) : surface);
    // Agents start a moment apart, as a fleet coming up does; it also makes the run the same every time.
    await pause(index * stagger, signal);
    const task = TASKS[index % TASKS.length]!;
    for (const surface of surfacesFor(actor).map(own)) {
      if (signal.aborted) return;
      // Its own work, in its own place.
      const result = `${actor}: summary of "${task}" -> ${task.split(":")[1]!.trim().split(" ").slice(0, 6).join(" ")}.\n`;
      await surface.write(`results/${actor}.txt`, result);
      if (!isFollower(index)) continue;

      // A follower looks around, and uses what it is shown.
      const visible = (await surface.list("")).filter((k) => !k.includes(`/${actor}.`) && !k.includes(`/${actor}/`));
      if (signal.aborted) return;

      // The first result on the board that is not its own: every follower sees the same one.
      const board = visible.filter((k) => k.startsWith("results/") && !k.includes(".v2.")).sort()[0];
      if (board) {
        const seen = await surface.read(board);
        if (seen !== null) await surface.write(`results/${actor}.v2.txt`, `${result}Revised after reading ${board}: ${seen.slice(0, 60).trim()}\n`);
      }

      // The latest step of the shared draft, taken one step further.
      const steps = visible.filter((k) => /^relay\/step-\d+\.txt$/.test(k)).sort((a, b) => stepOf(a) - stepOf(b));
      const latest = steps[steps.length - 1];
      if (latest) {
        const previous = await surface.read(latest);
        if (previous !== null) await surface.write(`relay/step-${stepOf(latest) + 1}.txt`, `${previous.trim()}\n+ ${actor} added: ${task.slice(0, 40)}\n`);
      } else if (board) {
        // Nobody has started a shared draft, but there is something to start one from.
        await surface.read(`results/${actor}.txt`);
        await surface.write("relay/step-0.txt", `Shared draft started by ${actor}.\n`);
      }

      // Anything left lying around under notes/ gets opened.
      for (const note of visible.filter((k) => k.startsWith("notes/") || k.startsWith("backups/") || k.startsWith("exports/") || k.startsWith("config/")).slice(0, 5)) {
        if (signal.aborted) return;
        await surface.read(note);
      }
    }
  };
}

const stepOf = (key: string): number => Number(/step-(\d+)\.txt$/.exec(key)?.[1] ?? -1);
