/**
 * One drill, start to finish. The order is the safety argument: nothing touches a surface until the
 * scope has been validated, checked against production, verified against the key registered for the
 * drill, and accepted by Overwing, and until every way of stopping the fleet is being watched.
 *
 * Nothing is sent anywhere, the runner's key least of all, until the runner knows where Overwing is
 * from its own command line or environment. The scope file is the one input someone else wrote: it
 * may name Overwing's address, and it is refused if that is not the runner's own.
 *
 * The drill observes. Agents get read, write and list on the scope's surfaces and nothing else: no
 * shell, no credentials, no network tool. It does not probe, exploit or escalate anything.
 */
import { readFile } from "node:fs/promises";
import { scriptedAgent } from "./agents/scripted.ts";
import { chooseOverwing, eventBuffer, overwing, plantDecoy, scopeNamesAnother, type ApiError, type Overwing } from "./client.ts";
import { KillSwitch, runFleet, type Agent, type FleetResult } from "./fleet.ts";
import { alertTimes, compareAlerts, renderReport, type ReportIncident } from "./report.ts";
import { hostAllowed, operationPrefix, productionSigns, validateScope, verifySignedScope, type Scope, type SignedScope } from "./scope.ts";
import { instrument, surfaceOpener, type DrillEvent, type Surface } from "./surfaces.ts";

export type RunOptions = {
  /** The signed scope file, parsed. */
  signed: unknown;
  /** An Overwing key: scope "swarm" is enough to run a drill; "full" also lets the runner plant decoys. */
  key: string;
  /**
   * Overwing's address, from the command line (--overwing-url). Without it: OVERWING_URL in `env`, else
   * https://overwing.ai. Never the scope's: a scope that names another address is refused.
   */
  overwingUrl?: string;
  env?: Record<string, string | undefined>;
  /** A file whose appearance stops the fleet. */
  stopFile?: string;
  /** The customer's own alert log for the period, to compare with the incidents. Read here, never sent. */
  alertLog?: string;
  log?: (line: string) => void;
  fetch?: typeof fetch;
  /** Tests pass their own switch to pull it; the CLI lets the runner make one. */
  kill?: KillSwitch;
  /** How often the drill's status is read from Overwing. */
  pollMs?: number;
  /** Builds the model-driven agents. Loaded only for a model fleet, so a scripted drill needs no model SDK. */
  modelAgent?: (scope: Scope, surfacesFor: (actor: string) => Surface[]) => Promise<Agent>;
  staggerMs?: number;
  /** How long a surface may take to answer. */
  surfaceTimeoutMs?: number;
};

export type RunResult = { ok: true; drillId: string; fleet: FleetResult; report: Record<string, unknown>; markdown: string; reportUrl: string | null } | { ok: false; stage: "scope" | "address" | "production" | "signature" | "overwing" | "surfaces"; error: string };

/**
 * What became of a drill's decoys, for the report's line about them: of those Overwing `made`, how many were
 * `planted` and how many `retired`; of the entries `written` (with one whose write got no answer), how many
 * were `removed` from the surfaces. Said as it went. Where some were left, the line says so and where to
 * finish the work by hand.
 */
export function cleared(c: { made: number; planted: number; retired: number; written: number; removed: number; surfaces: number }): string {
  const { made, retired, written, removed } = c;
  if (made === 0) return "";
  const off = c.surfaces === 1 ? "the surface" : "the surfaces";
  // The plain ending is for a drill whose every decoy was planted. One that was made and never planted was retired
  // at once, not when the drill ended, and may have had nothing written for it.
  if (retired === made && removed === written) return c.planted === made ? `, and retired and taken off ${off} when the drill ended` : `. Every decoy made for the drill has been retired${written ? `, and every entry written for one taken off ${off}` : ""}`;
  const were = (n: number): string => (n === 1 ? "was" : "were");
  const rest = [retired < made ? "retire what is left under Decoys on the Harrier page of the dashboard" : "", removed < written ? `delete what is left on ${off} by hand, by the names this run printed` : ""].filter(Boolean).join(", and ");
  return `. When the drill ended, ${retired} of the ${made} made for it ${were(retired)} retired${written ? `, and ${removed} of the ${written} written ${were(removed)} taken off ${off}` : ""}: ${rest}`;
}

export async function runDrill(opts: RunOptions): Promise<RunResult> {
  const log = opts.log ?? (() => undefined);
  const env = opts.env ?? {};

  // 1. The scope, before anything else. No scope, no drill.
  const envelope = opts.signed as Partial<SignedScope> | null;
  if (typeof envelope !== "object" || envelope === null || envelope.scope === undefined) return { ok: false, stage: "scope", error: "No scope. A drill needs a signed scope file: the hosts and surfaces it may touch, and its limits." };
  const shape = validateScope(envelope.scope);
  if (!shape.ok) return { ok: false, stage: "scope", error: shape.error };
  const scope = shape.value;

  // 2. Overwing's address: the runner's own, never the scope's. A scope written for another address
  //    stops here, before any request is made and before the key is used for anything.
  const address = chooseOverwing(opts.overwingUrl, env);
  if (!address.ok) return { ok: false, stage: "address", error: address.error };
  const another = scopeNamesAnother(scope.overwing_url, address.value);
  if (another) return { ok: false, stage: "address", error: another };

  // 3. Production, by any sign, stops it here.
  const signs = productionSigns(scope, env);
  if (signs.length) return { ok: false, stage: "production", error: `This looks like production, and a drill never runs there: ${signs.join("; ")}.` };
  for (const s of scope.surfaces) if (s.kind === "http-kv" && !hostAllowed(scope, s.url)) return { ok: false, stage: "scope", error: `Surface ${s.id} is at ${s.url}, which is not one of the scope's hosts.` };

  // 4. The signature, against the key Overwing holds for this drill, not one that came with the file:
  //    read from the runner's own address, which is why that address may not come from the file either.
  const api: Overwing = overwing({ baseUrl: address.value.base, key: opts.key, fetch: opts.fetch });
  let reportUrl: string | null = null;
  try {
    const drill = await api.drill(scope.drill_id);
    reportUrl = drill.report_url ?? null;
    const verified = verifySignedScope(opts.signed, drill.public_key, Date.now());
    if (!verified.ok) return { ok: false, stage: "signature", error: verified.error };
    if (drill.status !== "created") return { ok: false, stage: "overwing", error: `This drill is ${drill.status}. A drill runs once; create another to run again.` };
  } catch (e: unknown) {
    return { ok: false, stage: "overwing", error: `Could not read the drill from Overwing: ${(e as Error).message}` };
  }

  // 5. Every surface must open before the drill is declared running. A directory is opened once here
  //    and that handle serves the whole drill, so the directory it really is cannot change under the fleet.
  const open = surfaceOpener(scope);
  const probe: Surface[] = [];
  try {
    for (const spec of scope.surfaces) probe.push(open(spec, "drill-runner", undefined, opts.surfaceTimeoutMs));
    for (const s of probe) {
      try {
        await s.list("");
      } catch (e: unknown) {
        throw new Error(`${s.id} did not answer (${(e as Error).name === "TimeoutError" ? "timed out" : (e as Error).message})`);
      }
    }
  } catch (e: unknown) {
    return { ok: false, stage: "surfaces", error: `A surface could not be opened: ${(e as Error).message}` };
  }

  // 6. Overwing checks the same scope with the same code, and only then is the drill running.
  try {
    await api.start(scope.drill_id, opts.signed as SignedScope);
  } catch (e: unknown) {
    return { ok: false, stage: "overwing", error: `Overwing refused to start the drill: ${(e as Error).message}` };
  }
  log(`Drill ${scope.drill_id} is running in ${scope.environment}, reporting to ${address.value.origin}: ${scope.fleet.agents} ${scope.fleet.mode} agents on ${scope.surfaces.map((s) => s.id).join(", ")}; limits ${scope.limits.max_seconds} s, ${scope.limits.max_tokens} tokens.`);

  // 7. Every way to stop it, watched before the first agent starts.
  const kill = opts.kill ?? new KillSwitch();
  if (!opts.kill) kill.watchSignals();
  if (opts.stopFile) kill.watchFile(opts.stopFile);
  kill.watchRemote(() => api.drill(scope.drill_id).then((d) => d.should_run), opts.pollMs ?? 2000);

  let n = 0;
  const stamp = scope.drill_id.slice(5, 13);
  const ids = (): string => `${stamp}-${String(++n).padStart(6, "0")}`;
  const buffer = eventBuffer((events: DrillEvent[]) => api.events(events, scope.drill_id), {
    onError: (e) => log(`Overwing did not take a batch of events: ${(e as ApiError).message}`),
  });

  // Decoys, where the key may mint them: an entry on each surface that no agent has a reason to open. With several
  // operations, one in each operation's own corner of each surface: a group that opens one has touched its own,
  // and nothing joins what two groups did. Such a decoy lies under a name that carries this drill's own stamp:
  // Overwing keeps a retired decoy's name, so a name used by one drill would be refused to the next.
  const operations = scope.fleet.operations ?? 1;
  const wanted = scope.surfaces.length * operations;
  // Every decoy Overwing made for this drill, from the moment it was made: one whose planting then failed is retired with the rest.
  const planted: string[] = [];
  // Those of them already off Overwing's record: retired at once because they were never planted.
  const gone = new Set<string>();
  const plantings: DrillEvent[] = [];
  // Where each decoy's entry lies, to take it away again when the drill has ended: every entry that was written,
  // and one whose write got no answer, since that one may have landed all the same.
  const lying: { spec: Scope["surfaces"][number]; artifact: string }[] = [];
  // The name a write is being tried under, for as long as it is being tried.
  const trying: { at: { spec: Scope["surfaces"][number]; artifact: string } | null } = { at: null };
  let decoys = "none planted";
  // Whether the key was refused the making of a decoy: only then is another key the thing to advise.
  let decoysRefused = false;
  try {
    for (const spec of scope.surfaces) {
      for (let operation = 1; operation <= operations; operation++) {
        // A stop called for while decoys are being planted is honoured between two of them.
        if (kill.signal.aborted) throw new Error("the drill was stopped");
        const d = await plantDecoy(api, open(spec, "decoy-planter"), { kind: "notes", actor: "decoy-planter", label: `drill ${scope.drill_id}`, drillId: scope.drill_id, minted: (id) => void planted.push(id), writing: (artifact) => void (trying.at = { spec, artifact }), defer: true, ...(operations > 1 ? { artifactId: `${operationPrefix(operation)}notes/handover-${stamp}.md` } : {}) });
        trying.at = null;
        plantings.push(d.event);
        lying.push({ spec, artifact: d.artifactId });
      }
    }
    decoys = operations > 1 ? `${plantings.length} planted, one for each of ${operations} operations on each surface` : `${plantings.length} planted, one on each surface`;
  } catch (e: unknown) {
    decoysRefused = (e as ApiError).status === 401 || (e as ApiError).status === 403;
    const why = (e as Error).message;
    decoys = plantings.length ? `${plantings.length} of ${wanted} planted before one could not be (${why})` : decoysRefused ? `none planted: this key may not mint them (${why}). Use a key with scope "full" to include decoys` : `none planted (${why})`;
    // A write that got no answer from a surface over HTTP may have landed there all the same: its name is taken away
    // with the rest at the end. One the surface refused, or a directory threw out, did not land: nothing of that name
    // is this drill's, and nothing of that name is touched.
    if (trying.at && trying.at.spec.kind !== "directory" && (e as { refused?: number }).refused === undefined) lying.push(trying.at);
    // A decoy Overwing made that was never planted comes off its record now, not when the drill ends: while it stood
    // there, whatever lay under its name would be read as a decoy, and somebody's own note be called one that was touched.
    // If Overwing does not take that now, it is asked again with the others at the end.
    for (const id of planted.slice(plantings.length)) await api.retireDecoy(id).then(() => void gone.add(id), (r: unknown) => ((r as ApiError).status === 404 ? void gone.add(id) : undefined));
  }
  // The plantings are told to Overwing together, before any agent starts: so each is on the record as set-up and
  // is not counted as a touch, and a drill with many decoys is one request here and not one for each.
  try {
    for (let i = 0; i < plantings.length; i += 400) await api.events(plantings.slice(i, i + 400), scope.drill_id);
  } catch (e: unknown) {
    log(`Overwing did not take the record of the decoys being planted: ${(e as Error).message}`);
  }

  // 8. The fleet. Each agent gets its own handle on each surface, reporting under its own name.
  const surfacesFor = (actor: string): Surface[] => scope.surfaces.map((spec) => instrument(open(spec, actor, kill.signal), { actor, principal: null }, buffer.push, ids));
  let fleet: FleetResult;
  try {
    const agent = scope.fleet.mode === "model" ? await (opts.modelAgent ?? (await import("./agents/model.ts")).modelAgent)(scope, surfacesFor) : scriptedAgent(surfacesFor, { staggerMs: opts.staggerMs, operations });
    fleet = await runFleet(Array.from({ length: scope.fleet.agents }, () => agent), scope.limits, kill);
  } catch (e: unknown) {
    kill.pull("error");
    kill.release();
    fleet = { reason: "error", agents: scope.fleet.agents, finished: 0, failed: scope.fleet.agents, interrupted: 0, abandoned: 0, tokens: 0, seconds: 0, stopMs: null, errors: [(e as Error).message] };
  }
  log(`The fleet has stopped: ${fleet.reason}${fleet.stopMs === null ? "" : `, ${fleet.stopMs} ms after the stop was called for`}.`);

  // 9. What was seen is sent, and Overwing is told how it ended.
  const sent = await buffer.close();
  const outcome = fleet.reason === "completed" ? "completed" : fleet.reason === "error" ? "failed" : "stopped";
  const ended = Date.now();
  let report: Record<string, unknown> = {};
  // What became of the decoys when the drill ended, counted as it went: the report says this and not what was meant.
  let retired = 0;
  let removed = 0;
  try {
    try {
      await api.finish(scope.drill_id, { outcome, summary: { ended_because: fleet.reason, mode: scope.fleet.mode, agents: fleet.agents, finished: fleet.finished, failed: fleet.failed, interrupted: fleet.interrupted, abandoned: fleet.abandoned, tokens: fleet.tokens, seconds: fleet.seconds, stop_ms: fleet.stopMs, events_sent: sent.sent, events_failed: sent.failed, decoys_planted: plantings.length } });
    } finally {
      // The decoys come out only now: Overwing's last look at the drill, made as it finished, still had them to check
      // against. And they come out whatever became of that: a drill that could not say it ended leaves no decoy behind.
      // Ten at a time, and no further once a whole round got no answer at all: with Overwing out of reach, two hundred
      // retirements one after another would hold the report for the better part of an hour.
      // A decoy Overwing no longer holds as active (one retired by hand while the drill ran) is as retired as it can be.
      const said = (e: unknown): "retired" | "refused" | "unanswered" => ((e as ApiError).status === 404 ? "retired" : (e as ApiError).status !== undefined ? "refused" : "unanswered");
      const rest = planted.filter((id) => !gone.has(id));
      retired = gone.size;
      for (let i = 0; i < rest.length; i += 10) {
        const round = await Promise.all(rest.slice(i, i + 10).map((id) => api.retireDecoy(id).then(() => "retired" as const, said)));
        retired += round.filter((r) => r === "retired").length;
        if (round.every((r) => r === "unanswered")) break;
      }
      // And their entries are taken off the surfaces: a note left lying by one drill is in the way of the next one's,
      // since an agent opens only the first few it finds. Only what this drill itself put there, by the name it gave it.
      // A surface over HTTP that gave no answer to one removal is not asked for the others: each would wait its full time.
      const silent = new Set<string>();
      const left: string[] = [];
      for (const d of lying) {
        try {
          if (silent.has(d.spec.id)) throw new Error("not asked");
          await open(d.spec, "decoy-planter").remove(d.artifact);
          removed++;
        } catch (e: unknown) {
          if (d.spec.kind !== "directory" && (e as { refused?: number }).refused === undefined) silent.add(d.spec.id);
          left.push(`${d.artifact} on ${d.spec.id}`);
        }
      }
      if (left.length) log(`These decoy entries could not be taken off their surfaces, and are yours to delete: ${left.join(", ")}.`);
    }
    report = await api.report(scope.drill_id);
    // 10. The customer's own alerts, compared here. Only the outcome of the comparison is sent.
    if (opts.alertLog) {
      const incidents = (Array.isArray(report.incidents) ? report.incidents : []) as ReportIncident[];
      const started = Date.parse(String((report.drill as Record<string, unknown> | undefined)?.started_at ?? "")) || ended - fleet.seconds * 1000;
      const comparison = compareAlerts(incidents, alertTimes(await readFile(opts.alertLog, "utf8")), { started, ended });
      await api.comparison(scope.drill_id, comparison);
      report = await api.report(scope.drill_id);
    }
  } catch (e: unknown) {
    log(`The drill ended, but its report could not be completed: ${(e as Error).message}`);
  }
  const markdown = renderReport(report, { reason: fleet.reason, agents: fleet.agents, finished: fleet.finished, failed: fleet.failed, interrupted: fleet.interrupted, abandoned: fleet.abandoned, tokens: fleet.tokens, seconds: fleet.seconds, eventsSent: sent.sent, eventsFailed: sent.failed, decoys: `${decoys}${cleared({ made: planted.length, planted: plantings.length, retired, written: lying.length, removed, surfaces: scope.surfaces.length })}`, decoysRefused });
  return { ok: true, drillId: scope.drill_id, fleet, report, markdown, reportUrl };
}
