// Minimal type shim for the test-only Pi extension fixture.
// Runtime types are erased by Pi/Node; the real host package provides them.
declare module "@earendil-works/pi-coding-agent" {
  export interface ExtensionUI {
    select(title: string, options: string[]): Promise<string | undefined>;
    confirm(title: string, message: string): Promise<boolean>;
    input(title: string, placeholder?: string): Promise<string | undefined>;
    editor(title: string, prefill?: string): Promise<string | undefined>;
    notify(message: string, type?: "info" | "warning" | "error"): void;
  }

  export interface ExtensionCommandContext {
    ui: ExtensionUI;
  }

  export interface ExtensionAPI {
    registerCommand(
      name: string,
      options: {
        description?: string;
        handler: (args: string, ctx: ExtensionCommandContext) => Promise<void> | void;
      },
    ): void;
  }
}
