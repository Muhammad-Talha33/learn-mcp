import {
  App,
  type McpUiHostContext,
  applyDocumentTheme,
  applyHostFonts,
  applyHostStyleVariables,
} from "@modelcontextprotocol/ext-apps";
import { useEffect, useState } from "react";

// The one place a widget talks to its host, through the standard MCP Apps
// App class (@modelcontextprotocol/ext-apps). Nothing here is specific to
// Claude or ChatGPT: no window.openai, no host sniffing. Both hosts speak the
// same postMessage protocol to the iframe, so the same widget runs in either.
//
// What a widget gets:
//   - input:  the arguments the model called the tool with (ontoolinput);
//   - result: the tool's result (ontoolresult). Widgets read structuredContent,
//             the same object the tool's outputSchema describes;
//   - app:    for calling tools back through the host (app.callServerTool),
//             which the host sends to our server with the user's own token, so
//             the server checks company and role exactly as for any call.
// The theme and the host's CSS variables are applied to the page as they
// change, so the widget follows light and dark mode.

export interface ToolResultLike {
  isError?: boolean;
  content?: { type: string; text?: string }[];
  structuredContent?: unknown;
}

export interface WidgetState {
  app: App | null;
  input: Record<string, unknown> | null;
  result: ToolResultLike | null;
  error: string | null;
}

function applyHostContext(context: McpUiHostContext | undefined): void {
  if (!context) return;
  if (context.theme) applyDocumentTheme(context.theme);
  if (context.styles?.variables) applyHostStyleVariables(context.styles.variables);
  if (context.styles?.css?.fonts) applyHostFonts(context.styles.css.fonts);
}

export function useStockroomApp(name: string): WidgetState {
  const [state, setState] = useState<WidgetState>({ app: null, input: null, result: null, error: null });

  useEffect(() => {
    const app = new App({ name, version: "1.0.0" }, {}, { autoResize: true });
    // Handlers go on before connect(), so the first result isn't missed.
    app.ontoolinput = (params) => setState((s) => ({ ...s, input: params.arguments ?? {} }));
    app.ontoolresult = (result) => setState((s) => ({ ...s, result: result as ToolResultLike }));
    app.onhostcontextchanged = (context) => applyHostContext(context);
    app
      .connect()
      .then(() => {
        applyHostContext(app.getHostContext());
        setState((s) => ({ ...s, app }));
      })
      .catch((error: unknown) => setState((s) => ({ ...s, error: error instanceof Error ? error.message : String(error) })));
    return () => {
      void app.close();
    };
  }, [name]);

  return state;
}

/** The first text block of a tool result: what the server says when it refuses. */
export function resultText(result: ToolResultLike | null | undefined): string {
  return result?.content?.find((c) => c.type === "text")?.text ?? "";
}
