// What the suite puts on, or reads from, the page's window.
export {};

declare global {
  interface Window {
    __tauriCalls?: { cmd: string; args: unknown }[];
    __fireTauri?: (event: string, payload: unknown) => void;
    __TAURI_INTERNALS__?: unknown;
    __TAURI_EVENT_PLUGIN_INTERNALS__?: unknown;
    // Set by GraphView on mount.
    __cy?: { nodes(): { length: number } };
  }
}
