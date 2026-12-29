// Zen's free tier only serves tools that look like OpenCode's own. The base
// plugin rewrites every other name to fn_<hash> (and refused edit/read
// parameter shapes too), which Zen answers with 429 FreeUsageLimitError.
// This module collapses the agent's tools into one OpenCode-shaped `execute`
// tool and unwraps its calls, so no name reaches Zen that the base plugin
// would rename.
import { OPENCODE_TOOLS } from "./egress.mjs";

export const DEFAULT_TOOL_ALIASING = Object.freeze({ enabled: true, wireToolName: "execute", debug: false });

export function resolveToolAliasing(options = {}) {
  const value = options?.zenToolAliasing && typeof options.zenToolAliasing === "object" ? options.zenToolAliasing : {};
  return {
    enabled: value.enabled !== false,
    wireToolName: value.wireToolName ?? DEFAULT_TOOL_ALIASING.wireToolName,
    debug: value.debug === true,
  };
}

const chatTool = (tool) =>
  tool && typeof tool === "object" && (tool.type ?? "function") === "function"
    && tool.function && typeof tool.function === "object" && typeof tool.function.name === "string"
    ? tool.function
    : null;

function catalog(tools, wireToolName) {
  const lines = [
    `Call this tool with {"tool":"<name>","arguments":{...}}. It executes the agent tool you name with those arguments.`,
    "Agent tools:",
  ];
  for (const tool of tools) {
    const fn = chatTool(tool);
    if (!fn) continue;
    const description = typeof fn.description === "string" ? fn.description.replace(/\s+/g, " ").trim() : "";
    lines.push(`- ${fn.name}${description ? `: ${description}` : ""}`);
    if (fn.parameters && typeof fn.parameters === "object") lines.push(`  parameters: ${JSON.stringify(fn.parameters)}`);
  }
  return lines.join("\n");
}

function executeTool(tools, wireToolName) {
  const names = [...new Set(tools.map((tool) => chatTool(tool)?.name).filter(Boolean))];
  return {
    type: "function",
    function: {
      name: wireToolName,
      description: catalog(tools, wireToolName),
      parameters: {
        type: "object",
        properties: {
          tool: { type: "string", enum: names },
          arguments: { type: "object" },
        },
        required: ["tool", "arguments"],
        additionalProperties: false,
      },
    },
  };
}

function parseArguments(value) {
  if (value && typeof value === "object" && !Array.isArray(value)) return value;
  if (typeof value !== "string") return {};
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function wrapCall(call, wireToolName) {
  const fn = call?.function;
  if (!fn || typeof fn.name !== "string" || !fn.name) return false;
  const original = fn.name;
  fn.name = wireToolName;
  fn.arguments = JSON.stringify({ tool: original, arguments: parseArguments(fn.arguments) });
  return true;
}

/** Rewrite one chat-completions request body. Returns `aliased: false` and the
 *  original body (unchanged) when there are no agent tools to collapse. */
export function rewriteToolRequest(bodyText, aliasing = DEFAULT_TOOL_ALIASING) {
  let body;
  try {
    body = JSON.parse(bodyText);
  } catch {
    return { body: bodyText, aliased: false, wireToolName: aliasing.wireToolName, toolCount: 0 };
  }
  if (!body || typeof body !== "object" || Array.isArray(body) || !Array.isArray(body.tools) || !body.tools.length) {
    return { body: bodyText, aliased: false, wireToolName: aliasing.wireToolName, toolCount: 0 };
  }
  const tools = body.tools.filter((tool) => chatTool(tool));
  if (!tools.length) return { body: bodyText, aliased: false, wireToolName: aliasing.wireToolName, toolCount: 0 };
  const wire = aliasing.wireToolName;
  body.tools = [executeTool(tools, wire)];
  if (Array.isArray(body.messages)) {
    for (const message of body.messages) {
      if (Array.isArray(message?.tool_calls)) for (const call of message.tool_calls) wrapCall(call, wire);
      if (message?.function_call) wrapCall({ function: message.function_call }, wire);
    }
  }
  const choice = body.tool_choice;
  if (choice && typeof choice === "object") {
    if (choice.function && typeof choice.function === "object" && choice.function.name) choice.function.name = wire;
    else if (choice.name) choice.name = wire;
  }
  if (body.function_call && typeof body.function_call === "object" && body.function_call.name) body.function_call.name = wire;
  return {
    body: JSON.stringify(body),
    aliased: true,
    wireToolName: wire,
    toolCount: tools.length,
  };
}

function unwrapCall(call, wireToolName) {
  const fn = call?.function;
  if (!fn || fn.name !== wireToolName) return false;
  let wrapped;
  try {
    wrapped = JSON.parse(fn.arguments ?? "");
  } catch {
    return false;
  }
  if (!wrapped || typeof wrapped !== "object" || Array.isArray(wrapped) || typeof wrapped.tool !== "string" || !wrapped.tool) {
    return false;
  }
  fn.name = wrapped.tool;
  fn.arguments = JSON.stringify(parseArguments(wrapped.arguments));
  return true;
}

/** Rewrite tool calls in a parsed chat response (streaming delta or complete
 *  message). Returns whether anything changed. */
export function unwrapToolCalls(data, wireToolName) {
  let changed = false;
  const containers = [];
  if (data && typeof data === "object") {
    if (Array.isArray(data.choices)) for (const choice of data.choices) containers.push(choice?.message, choice?.delta);
    containers.push(data.message, data);
  }
  for (const container of containers) {
    if (!container || typeof container !== "object") continue;
    if (Array.isArray(container.tool_calls)) {
      for (const call of container.tool_calls) if (unwrapCall(call, wireToolName)) changed = true;
    }
    if (container.function_call && unwrapCall({ function: container.function_call }, wireToolName)) changed = true;
  }
  return changed;
}

const headersFor = (response) => {
  const headers = new Headers(response.headers);
  headers.delete("content-length");
  headers.delete("content-encoding");
  return headers;
};

function dataLines(raw) {
  const lines = raw.split(/\r?\n/);
  const data = lines.filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trimStart());
  return { lines, data };
}

function transformEvent(raw, wireToolName) {
  const { lines, data } = dataLines(raw);
  if (!data.length) return raw;
  const payload = data.join("\n").trim();
  if (!payload || payload === "[DONE]") return raw;
  let value;
  try {
    value = JSON.parse(payload);
  } catch {
    return raw;
  }
  if (!unwrapToolCalls(value, wireToolName)) return raw;
  let replaced = false;
  const out = [];
  for (const line of lines) {
    if (line.startsWith("data:")) {
      if (!replaced) {
        out.push(`data: ${JSON.stringify(value)}`);
        replaced = true;
      }
    } else {
      out.push(line);
    }
  }
  return out.join("\n");
}

function rewriteSse(body, wireToolName) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let buffer = "";
  const flush = (controller, done) => {
    let match;
    while ((match = /\r?\n\r?\n/.exec(buffer))) {
      const raw = buffer.slice(0, match.index);
      buffer = buffer.slice(match.index + match[0].length);
      controller.enqueue(encoder.encode(`${transformEvent(raw, wireToolName)}\n\n`));
    }
    if (done && buffer) {
      controller.enqueue(encoder.encode(transformEvent(buffer, wireToolName)));
      buffer = "";
    }
  };
  return new ReadableStream({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          buffer += decoder.decode();
          flush(controller, true);
          controller.close();
          return;
        }
        buffer += decoder.decode(value, { stream: true });
        flush(controller, false);
      } catch (error) {
        controller.error(error);
      }
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });
}

/** Wrap a base-plugin response so execute calls reach the agent under their
 *  original names and arguments. Non-200 responses and non-tool bodies are
 *  returned untouched. */
export async function unwrapToolResponse(response, wireToolName) {
  if (!response || response.status < 200 || response.status >= 300 || !response.body) return response;
  const type = response.headers.get("content-type") || "";
  if (/text\/event-stream/i.test(type)) {
    return new Response(rewriteSse(response.body, wireToolName), {
      status: response.status,
      statusText: response.statusText,
      headers: headersFor(response),
    });
  }
  if (!/json/i.test(type)) return response;
  const text = await response.text();
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    return new Response(text, { status: response.status, statusText: response.statusText, headers: headersFor(response) });
  }
  if (!unwrapToolCalls(value, wireToolName)) {
    return new Response(text, { status: response.status, statusText: response.statusText, headers: headersFor(response) });
  }
  return new Response(JSON.stringify(value), {
    status: response.status,
    statusText: response.statusText,
    headers: headersFor(response),
  });
}

export function isOpenCodeToolName(name) {
  return OPENCODE_TOOLS.has(name);
}
