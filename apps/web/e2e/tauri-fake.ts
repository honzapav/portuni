// A stand-in for the desktop shell's side of the Tauri boundary
// (lib/tauri-invoke.ts, @tauri-apps/api), installed before the app loads.
// `api_request` goes on to the suite's backend through the Vite proxy, so
// page.route() can still fake individual server answers; every other command
// gets the answer a healthy shell would give. Calls are recorded in
// window.__tauriCalls and an event is fired with window.__fireTauri.
import { expect, type Page } from "@playwright/test";

type FakeDataMode = "local" | "central";

interface TauriCall {
  cmd: string;
  args: unknown;
}

interface FakeOptions {
  dataMode: FakeDataMode;
}

export async function installTauriFake(page: Page, opts: FakeOptions): Promise<void> {
  await page.addInitScript(({ dataMode }: FakeOptions) => {
    const label = "ws:e2e";
    const callbacks = new Map<number, (payload: unknown) => void>();
    const listeners = new Map<string, number[]>();
    const calls: { cmd: string; args: unknown }[] = [];
    let nextId = 1;

    const answers: Record<string, unknown> = {
      get_data_mode: { mode: dataMode, server_url: dataMode === "central" ? "https://central.invalid" : null },
      auth_status: { configured: true, logged_in: true, user: { email: "e2e@example.invalid", name: "E2E" } },
      workspace_migration_status: false,
      get_turso_status: { config_exists: true, url_set: false, token_set: false, url: null },
      get_backend_port: 1,
      list_workspaces: [],
      get_app_version: "0.0.0-e2e",
      check_update: null,
    };

    async function apiRequest(args: {
      method: string;
      path: string;
      body: string | null;
      headers: Record<string, string>;
    }): Promise<{ status: number; body: string }> {
      const res = await fetch(`/api${args.path}`, {
        method: args.method,
        headers: args.headers,
        body: args.body ?? undefined,
      });
      return { status: res.status, body: await res.text() };
    }

    window.__tauriCalls = calls;
    window.__TAURI_EVENT_PLUGIN_INTERNALS__ = {
      unregisterListener: (_event: string, id: number) => callbacks.delete(id),
    };
    window.__TAURI_INTERNALS__ = {
      metadata: { currentWindow: { label }, currentWebview: { label, windowLabel: label } },
      transformCallback(cb: (payload: unknown) => void, once = false): number {
        const id = nextId++;
        callbacks.set(id, (payload) => {
          if (once) callbacks.delete(id);
          cb?.(payload);
        });
        return id;
      },
      unregisterCallback: (id: number) => callbacks.delete(id),
      convertFileSrc: (path: string) => path,
      async invoke(cmd: string, args: Record<string, unknown> = {}): Promise<unknown> {
        calls.push({ cmd, args });
        if (cmd === "plugin:event|listen") {
          const event = args.event as string;
          const handler = args.handler as number;
          listeners.set(event, [...(listeners.get(event) ?? []), handler]);
          return handler;
        }
        if (cmd === "plugin:event|unlisten") return null;
        if (cmd === "api_request") return apiRequest(args as Parameters<typeof apiRequest>[0]);
        return cmd in answers ? answers[cmd] : null;
      },
    };
    window.__fireTauri = (event: string, payload: unknown = null) => {
      for (const id of listeners.get(event) ?? []) callbacks.get(id)?.({ event, id, payload });
    };

    localStorage.setItem(`portuni:${label.slice(3)}:locale`, "en");
  }, opts);
}

export async function tauriCalls(page: Page, cmd: string): Promise<TauriCall[]> {
  return page.evaluate(
    (name) => (window.__tauriCalls ?? []).filter((c) => c.cmd === name),
    cmd,
  );
}

// The app subscribes after an async import, so an event fired before that is
// lost the way it would be in the shell; a test waits for the subscription.
export async function waitForTauriListener(page: Page, event: string): Promise<void> {
  await expect
    .poll(async () => (await tauriCalls(page, "plugin:event|listen")).some((c) => (c.args as { event?: string }).event === event))
    .toBe(true);
}

export async function fireTauriEvent(page: Page, event: string, payload: unknown = null): Promise<void> {
  await page.evaluate(
    ([name, data]) => window.__fireTauri?.(name, data),
    [event, payload] as const,
  );
}
