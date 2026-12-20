import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/**
 * Test extension for exercising real Pi RPC dialogs through the console.
 * Invoke with `/rpc-dialogs`, `/rpc-dialogs select`, `/rpc-dialogs confirm`,
 * `/rpc-dialogs input`, or `/rpc-dialogs editor`.
 */
export default function rpcDialogsExtension(pi: ExtensionAPI): void {
  pi.registerCommand("rpc-dialogs", {
    description: "Exercise select, confirm, input, and editor dialogs through RPC",
    handler: async (args: string, ctx) => {
      const which = args.trim() || "all";
      const results: string[] = [];

      if (which === "all" || which === "select") {
        const choice = await ctx.ui.select("Select a greeting", ["Hello", "Hi", "Howdy"]);
        results.push(`select=${String(choice)}`);
      }
      if (which === "all" || which === "confirm") {
        const confirmed = await ctx.ui.confirm(
          "Confirm dialog test",
          "Proceed with the dialog test?",
        );
        results.push(`confirm=${String(confirmed)}`);
      }
      if (which === "all" || which === "input") {
        const value = await ctx.ui.input("Input dialog test", "Type a short value");
        results.push(`input=${String(value)}`);
      }
      if (which === "all" || which === "editor") {
        const value = await ctx.ui.editor("Editor dialog test", "line one\nline two");
        results.push(`editor=${String(value)}`);
      }

      ctx.ui.notify(`rpc-dialogs: ${results.join("; ")}`, "info");
    },
  });
}
