// Scripted RunnerAdapter for tests (spec: "adapters/fake.ts"). Not
// registered in production -- the registry issue decides where this is
// wired up, and it is test-only there too.

import { RunEndedError } from "../types.js";
import type {
  CanonicalEvent,
  DeltaFrame,
  EventSink,
  RunHandle,
  RunStart,
  RunnerAdapter,
  RunnerAvailability,
  RunnerCapabilities,
  RunnerContextBreakdown,
  RunnerMcpLoginResult,
  RunnerMcpServer,
  RunnerMcpServerAction,
  RunnerModel,
  RunEndReason,
} from "../types.js";

// A step is either a canonical event/delta to emit, a pause (the script
// blocks until the returned RunHandle's send()/answer() is called, whichever
// kind the step names, simulating a run genuinely waiting on input), or an
// explicit end: the run stops there with that reason, the way a real
// adapter reports a provider limit/error (#411) instead of the "completed"
// a script running to its end reports.
export type FakeScriptStep =
  | CanonicalEvent
  | DeltaFrame
  | { wait: "message" | "answer" }
  | { end: RunEndReason };

export interface FakeRunnerAdapterOptions {
  script: readonly FakeScriptStep[];
  agentSessionId?: string | null;
  availability?: Partial<RunnerAvailability>;
  // #376: models() just returns this fixed list -- the fake has no live
  // query to fill a cache from, and no test needs it to.
  models?: readonly RunnerModel[];
  // A live run's contextUsage() answer; an Error is thrown instead. Left
  // out, the run's handle has no contextUsage (a runner that cannot tell).
  contextUsage?: RunnerContextBreakdown | Error;
  // capabilities()'s answer; an Error is thrown instead. Left out, the
  // adapter has no capabilities().
  capabilities?: RunnerCapabilities | Error;
  // A live run's MCP servers; an Error is thrown instead. Left out, the
  // run's handle has no mcpServers/setMcpServer. The handle's actions
  // change this list (enable/disable, reconnect), shared by every run.
  mcpServers?: RunnerMcpServer[] | Error;
  // A reconnect leaves a server that needs a sign-in as it is (a process
  // that does not take a new token over), and rejects like the SDK does.
  reconnectKeepsNeedsAuth?: boolean;
  // The state a server comes up in when enabled or reconnected, by name;
  // "connected" when left out. Like the SDK, the action is applied first
  // and then rejects ("Server status: <state>") when that is not
  // "connected".
  connectsAs?: Record<string, RunnerMcpServer["status"]>;
  // Every act of the live run's handle throws this (a runner refusing).
  mcpActionError?: Error;
  // listMcpServers()'s answer; an Error is thrown instead. Left out, the
  // adapter has no listMcpServers().
  profileMcpServers?: RunnerMcpServer[] | Error;
  // loginMcpServer() itself; left out, the adapter has none.
  login?: (input: {
    instanceEnv: Readonly<Record<string, string>>;
    name: string;
    signal: AbortSignal;
    cwd?: string;
  }) => Promise<RunnerMcpLoginResult>;
}

function isWaitStep(step: FakeScriptStep): step is { wait: "message" | "answer" } {
  return "wait" in step;
}

function isEndStep(step: FakeScriptStep): step is { end: RunEndReason } {
  return "end" in step;
}

export class FakeRunnerAdapter implements RunnerAdapter {
  readonly id = "fake";
  private readonly script: readonly FakeScriptStep[];
  private readonly agentSessionIdValue: string | null;
  private readonly availability: RunnerAvailability;
  private readonly modelsList: readonly RunnerModel[];
  // Test-only visibility for RunHandle.setModel (#375) -- the last model
  // any live run's handle was asked to switch to, or null if never called.
  private lastSetModel: string | null = null;

  getLastSetModel(): string | null {
    return this.lastSetModel;
  }

  // Test-only visibility for the RunStart the last start() was handed
  // (#460): what a run was seeded with -- its orientation above all -- is
  // otherwise invisible from outside the adapter.
  private lastRunStart: RunStart | null = null;

  getLastRunStart(): RunStart | null {
    return this.lastRunStart;
  }

  // Test-only: how often a live run was asked for its context usage.
  contextUsageCalls = 0;
  private readonly contextUsageAnswer: RunnerContextBreakdown | Error | undefined;
  capabilities?: (input: { instanceEnv: Readonly<Record<string, string>>; maxAgeMs?: number }) => Promise<RunnerCapabilities>;
  // Test-only: the live servers as the handle's actions left them, and
  // every action asked of a live run.
  liveMcp: RunnerMcpServer[] | Error | undefined;
  mcpActions: Array<{ name: string; action: RunnerMcpServerAction }> = [];
  listMcpServersCalls = 0;
  // Test-only: the folder each listMcpServers() call was asked to list from.
  listMcpServersCwds: Array<string | undefined> = [];
  private readonly reconnectKeepsNeedsAuth: boolean;
  private readonly connectsAs: Record<string, RunnerMcpServer["status"]>;
  private readonly mcpActionError: Error | undefined;
  listMcpServers?: (input: { instanceEnv: Readonly<Record<string, string>>; cwd?: string }) => Promise<RunnerMcpServer[]>;
  loginMcpServer?: (input: {
    instanceEnv: Readonly<Record<string, string>>;
    name: string;
    signal: AbortSignal;
    cwd?: string;
  }) => Promise<RunnerMcpLoginResult>;

  async models(): Promise<RunnerModel[]> {
    return [...this.modelsList];
  }

  constructor(opts: FakeRunnerAdapterOptions) {
    this.script = opts.script;
    this.agentSessionIdValue = opts.agentSessionId ?? null;
    this.modelsList = opts.models ?? [];
    this.contextUsageAnswer = opts.contextUsage;
    this.liveMcp = opts.mcpServers instanceof Error ? opts.mcpServers : opts.mcpServers?.map((m) => ({ ...m }));
    this.reconnectKeepsNeedsAuth = opts.reconnectKeepsNeedsAuth ?? false;
    this.connectsAs = opts.connectsAs ?? {};
    this.mcpActionError = opts.mcpActionError;
    const profile = opts.profileMcpServers;
    if (profile !== undefined) {
      this.listMcpServers = async (input) => {
        this.listMcpServersCalls++;
        this.listMcpServersCwds.push(input.cwd);
        if (profile instanceof Error) throw profile;
        return profile.map((m) => ({ ...m }));
      };
    }
    if (opts.login) this.loginMcpServer = opts.login;
    const capabilities = opts.capabilities;
    if (capabilities !== undefined) {
      this.capabilities = async () => {
        if (capabilities instanceof Error) throw capabilities;
        return capabilities;
      };
    }
    this.availability = {
      installed: true,
      version: "fake-1.0.0",
      logged_in: true,
      instances_supported: false,
      ...opts.availability,
    };
  }

  async detect(): Promise<RunnerAvailability> {
    return this.availability;
  }

  async start(run: RunStart, sink: EventSink): Promise<RunHandle> {
    this.lastRunStart = run;
    const agentSessionIdValue = this.agentSessionIdValue;
    let ended = false;
    let stopped = false;
    let waitingFor: "message" | "answer" | null = null;
    let resumeWaiting: (() => void) | null = null;

    const emitEnded = (reason: RunEndReason) => {
      if (ended) return;
      ended = true;
      sink({ kind: "run_ended", payload: { run_id: run.runId, reason, usage: null } });
    };

    // Runs synchronously up to the first `wait` step (or the end of the
    // script) since nothing here awaits a real timer -- a wait-free script
    // has fully played out, including the trailing run_ended, by the time
    // start()'s caller observes the returned handle.
    const playScript = async () => {
      for (const step of this.script) {
        if (stopped) return;
        if (isEndStep(step)) {
          emitEnded(step.end);
          return;
        }
        if (isWaitStep(step)) {
          waitingFor = step.wait;
          await new Promise<void>((resolve) => {
            resumeWaiting = resolve;
          });
          waitingFor = null;
          if (stopped) return;
          continue;
        }
        sink(step);
      }
      emitEnded("completed");
    };

    void playScript();

    const resolveWait = (kind: "message" | "answer") => {
      if (waitingFor === kind && resumeWaiting) {
        const resolve = resumeWaiting;
        resumeWaiting = null;
        resolve();
      }
    };

    const stopAndResume = () => {
      stopped = true;
      if (resumeWaiting) {
        const resolve = resumeWaiting;
        resumeWaiting = null;
        resolve();
      }
    };

    return {
      async send(): Promise<void> {
        // #489: mirrors the real adapter -- once the run has ended (the
        // script ran out, an `end` step, close()) there is no one left to
        // read the message, so the caller is told instead of the message
        // vanishing into a script that will never resume.
        if (ended || stopped) throw new RunEndedError("send: the fake run has ended");
        resolveWait("message");
      },
      async answer(): Promise<void> {
        resolveWait("answer");
      },
      // #378: mirrors the real Claude adapter -- interrupt() only cancels
      // whatever turn is in flight, it never ends the run. The script (if
      // paused at a wait step) stays paused; ending the run is close()'s
      // job alone.
      async interrupt(): Promise<void> {
        // no-op
      },
      async close(): Promise<void> {
        if (ended) return;
        stopAndResume();
        emitEnded("completed");
      },
      setModel: async (model: string | null): Promise<void> => {
        this.lastSetModel = model;
      },
      ...(this.contextUsageAnswer !== undefined
        ? {
            contextUsage: async (): Promise<RunnerContextBreakdown> => {
              this.contextUsageCalls++;
              const answer = this.contextUsageAnswer;
              if (answer instanceof Error) throw answer;
              if (ended || stopped) throw new RunEndedError("contextUsage: the fake run has ended");
              return answer as RunnerContextBreakdown;
            },
          }
        : {}),
      ...(this.liveMcp !== undefined
        ? {
            mcpServers: async (): Promise<RunnerMcpServer[]> => {
              const live = this.liveMcp;
              if (live instanceof Error) throw live;
              if (ended || stopped) throw new RunEndedError("mcpServers: the fake run has ended");
              return (live ?? []).map((m) => ({ ...m }));
            },
            setMcpServer: async (name: string, action: RunnerMcpServerAction): Promise<void> => {
              const live = this.liveMcp;
              if (live instanceof Error) throw live;
              if (ended || stopped) throw new RunEndedError("setMcpServer: the fake run has ended");
              const server = live?.find((m) => m.name === name);
              if (!server) throw new Error(`setMcpServer: no server ${name}`);
              if (server.managed) throw new Error(`setMcpServer: ${name} is managed by Portuni`);
              if (this.mcpActionError) throw this.mcpActionError;
              this.mcpActions.push({ name, action });
              if (action === "disable") {
                server.status = "disabled";
                return;
              }
              const keep = action === "reconnect" && server.status === "needs_auth" && this.reconnectKeepsNeedsAuth;
              server.status = keep ? "needs_auth" : (this.connectsAs[name] ?? "connected");
              if (server.status !== "connected") throw new Error(`Server status: ${server.status}`);
            },
          }
        : {}),
      agentSessionId(): string | null {
        return agentSessionIdValue;
      },
      pid(): number | null {
        return null;
      },
    };
  }
}
