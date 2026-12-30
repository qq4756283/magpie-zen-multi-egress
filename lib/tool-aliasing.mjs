// Zen's free tier only serves tools that look like OpenCode's own. The base
// plugin rewrites every other name to fn_<hash> (and refused edit/read
// parameter shapes too), which Zen answers with 429 FreeUsageLimitError.
//
// Every agent tool collapses into one OpenCode-shaped `execute` tool (the
// wire shape that is proven to answer 200). A direct wire mapping (bash ->
// shell, ...) is kept behind zenToolAliasing.directToolMapping, default off:
// Zen's free tier answers those direct wire definitions with 429
// FreeUsageLimitError too.
//
// A response whose tool-call arguments are not valid JSON (the model emitted
// broken nested JSON) is rejected before it reaches the agent and the request
// is retried upstream a bounded number of times.
import { OPENCODE_TOOLS } from "./egress.mjs";

export const DEFAULT_TOOL_ALIASING = Object.freeze({ enabled: true, wireToolName: "execute", debug: false, directToolMapping: false });
export const DEFAULT_TOOL_CALL_RETRY_MAX = 3;

/** DSH agent tool name -> OpenCode wire name (opt-in only: Zen 429s these
 *  direct wire definitions; kept for directToolMapping=true). `params` renames
 *  the top-level parameter properties on both the wire schema and the response
 *  arguments: DSH's read (file_path+offset+limit) and edit (old_string+new_string)
 *  would trip the base plugin's REFUSED_WITH_PARAMETERS rename to fn_<hash>. */
export const DIRECT_TOOL_MAP = Object.freeze({
  bash: Object.freeze({ name: "shell" }),
  write: Object.freeze({ name: "write" }),
  glob: Object.freeze({ name: "glob" }),
  grep: Object.freeze({ name: "grep" }),
  skill: Object.freeze({ name: "skill" }),
  subagent: Object.freeze({ name: "subagent" }),
  web_search: Object.freeze({ name: "websearch" }),
  web_fetch: Object.freeze({ name: "webfetch" }),
  ask_user_question: Object.freeze({ name: "question" }),
  read: Object.freeze({ name: "read", params: Object.freeze({ file_path: "path" }) }),
  edit: Object.freeze({ name: "edit", params: Object.freeze({ old_string: "old_text", new_string: "new_text" }) }),
});

const invert = (map) => Object.fromEntries(Object.entries(map || {}).map(([k, v]) => [v, k]));
const WIRE_DIRECT = new Map(Object.entries(DIRECT_TOOL_MAP).map(([dsh, v]) => [v.name, { name: dsh, params: invert(v.params) }]));
export const DIRECT_WIRE_NAMES = new Set(WIRE_DIRECT.keys());

export function resolveToolAliasing(options = {}) {
  const value = options?.zenToolAliasing && typeof options.zenToolAliasing === "object" ? options.zenToolAliasing : {};
  return {
    enabled: value.enabled !== false,
    wireToolName: value.wireToolName ?? DEFAULT_TOOL_ALIASING.wireToolName,
    debug: value.debug === true,
    directToolMapping: value.directToolMapping === true,
  };
}

const chatTool = (tool) =>
  tool && typeof tool === "object" && (tool.type ?? "function") === "function"
    && tool.function && typeof tool.function === "object" && typeof tool.function.name === "string"
    ? tool.function
    : null;

function renameParamSchema(schema, params) {
  if (!params || !schema || typeof schema !== "object") return schema;
  const out = { ...schema };
  if (schema.properties && typeof schema.properties === "object") {
    const props = {};
    for (const [key, value] of Object.entries(schema.properties)) props[params[key] ?? key] = value;
    out.properties = props;
  }
  if (Array.isArray(schema.required)) out.required = schema.required.map((key) => params[key] ?? key);
  return out;
}

function toDirectWireTool(tool) {
  const fn = chatTool(tool);
  const target = fn && DIRECT_TOOL_MAP[fn.name];
  if (!target) return null;
  const nextFn = { ...fn, name: target.name };
  if (target.params) nextFn.parameters = renameParamSchema(fn.parameters, target.params);
  return { ...tool, function: nextFn };
}

function mapArgsJson(args, params) {
  if (typeof args !== "string" || !params) return args;
  let obj;
  try { obj = JSON.parse(args); } catch { return args; }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return args;
  const out = {};
  for (const [key, value] of Object.entries(obj)) out[params[key] ?? key] = value;
  return JSON.stringify(out);
}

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
  const directOn = aliasing.directToolMapping === true;
  const directTools = [];
  const rest = [];
  for (const tool of tools) {
    const direct = directOn ? toDirectWireTool(tool) : null;
    if (direct) directTools.push(direct);
    else rest.push(tool);
  }
  body.tools = [...directTools, ...(rest.length ? [executeTool(rest, wire)] : [])];
  const wireNameFor = (name) => (directOn && DIRECT_TOOL_MAP[name] ? DIRECT_TOOL_MAP[name].name : wire);
  if (Array.isArray(body.messages)) {
    for (const message of body.messages) {
      if (Array.isArray(message?.tool_calls)) {
        for (const call of message.tool_calls) {
          const fn = call?.function;
          const target = directOn && fn && DIRECT_TOOL_MAP[fn.name];
          if (target) {
            fn.name = target.name;
            if (target.params) fn.arguments = mapArgsJson(fn.arguments, target.params);
          } else wrapCall(call, wire);
        }
      }
      if (message?.function_call) {
        const target = directOn && DIRECT_TOOL_MAP[message.function_call.name];
        if (target) {
          message.function_call.name = target.name;
          if (target.params) message.function_call.arguments = mapArgsJson(message.function_call.arguments, target.params);
        } else wrapCall({ function: message.function_call }, wire);
      }
    }
  }
  const choice = body.tool_choice;
  if (choice && typeof choice === "object") {
    if (choice.function && typeof choice.function === "object" && choice.function.name) choice.function.name = wireNameFor(choice.function.name);
    else if (choice.name) choice.name = wireNameFor(choice.name);
  }
  if (body.function_call && typeof body.function_call === "object" && body.function_call.name) body.function_call.name = wireNameFor(body.function_call.name);
  return {
    body: JSON.stringify(body),
    aliased: true,
    wireToolName: wire,
    toolCount: tools.length,
    directToolCount: directTools.length,
    wrappedToolCount: rest.length,
  };
}

function unwrapCall(call, wireToolName, direct = false) {
  const fn = call?.function;
  if (!fn || typeof fn.name !== "string" || !fn.name) return false;
  if (fn.name !== wireToolName) {
    if (!direct) return false;
    const target = WIRE_DIRECT.get(fn.name);
    if (!target) return false;
    fn.name = target.name;
    if (target.params) fn.arguments = mapArgsJson(fn.arguments, target.params);
    return true;
  }
  let wrapped;
  try {
    wrapped = JSON.parse(fn.arguments ?? "");
  } catch {
    return false;
  }
  if (!wrapped || typeof wrapped !== "object" || Array.isArray(wrapped) || typeof wrapped.tool !== "string" || !wrapped.tool || !Object.hasOwn(wrapped, "arguments") || !wrapped.arguments || typeof wrapped.arguments !== "object" || Array.isArray(wrapped.arguments)) {
    return false;
  }
  fn.name = wrapped.tool;
  fn.arguments = JSON.stringify(parseArguments(wrapped.arguments));
  return true;
}

/** Rewrite tool calls in a parsed chat response (streaming delta or complete
 *  message). Returns whether anything changed. */
export function unwrapToolCalls(data, wireToolName, direct = false) {
  let changed = false;
  const containers = [];
  if (data && typeof data === "object") {
    if (Array.isArray(data.choices)) for (const choice of data.choices) containers.push(choice?.message, choice?.delta);
    containers.push(data.message, data);
  }
  for (const container of containers) {
    if (!container || typeof container !== "object") continue;
    if (Array.isArray(container.tool_calls)) {
      for (const call of container.tool_calls) if (unwrapCall(call, wireToolName, direct)) changed = true;
    }
    if (container.function_call && unwrapCall({ function: container.function_call }, wireToolName, direct)) changed = true;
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

function transformEvent(raw, wireToolName, direct = false) {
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
  if (!unwrapToolCalls(value, wireToolName, direct)) return raw;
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

function rewriteSse(body, wireToolName, direct = false) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let buffer = "";
  const flush = (controller, done) => {
    let match;
    while ((match = /\r?\n\r?\n/.exec(buffer))) {
      const raw = buffer.slice(0, match.index);
      buffer = buffer.slice(match.index + match[0].length);
      controller.enqueue(encoder.encode(`${transformEvent(raw, wireToolName, direct)}\n\n`));
    }
    if (done && buffer) {
      controller.enqueue(encoder.encode(transformEvent(buffer, wireToolName, direct)));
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
export async function unwrapToolResponse(response, wireToolName, direct = false) {
  if (!response || response.status < 200 || response.status >= 300 || !response.body) return response;
  const type = response.headers.get("content-type") || "";
  if (/text\/event-stream/i.test(type)) {
    return new Response(rewriteSse(response.body, wireToolName, direct), {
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
  if (!unwrapToolCalls(value, wireToolName, direct)) {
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

// ---------------------------------------------------------------------------
// Tool-call JSON validation and bounded retry for tool-carrying responses.
// A tool request is buffered (SSE or JSON) so every tool call can be checked
// before the agent sees it: invalid argument JSON is retried upstream.
// ---------------------------------------------------------------------------

const isSseType = (contentType) => /text\/event-stream/i.test(contentType || "");
const isJsonType = (contentType) => /json/i.test(contentType || "");

function messageToolCalls(value) {
  const out = [];
  if (!value || typeof value !== "object" || !Array.isArray(value.choices)) return out;
  for (let ci = 0; ci < value.choices.length; ci++) {
    const choice = value.choices[ci] ?? {};
    const holder = choice.delta ?? choice.message;
    if (!holder || typeof holder !== "object") continue;
    if (Array.isArray(holder.tool_calls)) {
      for (const call of holder.tool_calls) {
        if (!call || typeof call !== "object") continue;
        const fn = call.function && typeof call.function === "object" ? call.function : {};
        out.push({ choice: ci, index: call.index ?? 0, name: fn.name, arguments: fn.arguments });
      }
    }
  }
  return out;
}

/** Collect every tool call in a buffered chat-completions response. SSE
 *  argument fragments are concatenated by (choice,index). */
export function collectToolCalls(text, contentType) {
  if (typeof text !== "string" || !text) return [];
  if (isSseType(contentType)) {
    const acc = new Map();
    for (const block of text.split(/\r?\n\r?\n/)) {
      const payload = block.split(/\r?\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).join("\n").trim();
      if (!payload || payload === "[DONE]") continue;
      let value;
      try { value = JSON.parse(payload); } catch { continue; }
      for (const part of messageToolCalls(value)) {
        const key = `${part.choice}:${part.index}`;
        const cur = acc.get(key) ?? { name: "", arguments: "", chunks: 0 };
        if (typeof part.name === "string" && part.name) cur.name = part.name;
        if (typeof part.arguments === "string") cur.arguments += part.arguments;
        cur.chunks++;
        acc.set(key, cur);
      }
    }
    return [...acc.values()].map(({ name, arguments: args }) => ({ name, arguments: args }));
  }
  if (isJsonType(contentType)) {
    let value;
    try { value = JSON.parse(text); } catch { return []; }
    return messageToolCalls(value).map((p) => ({ name: p.name, arguments: p.arguments }));
  }
  return [];
}

function checkOneToolCall(call, wireToolName) {
  const args = call.arguments;
  let parsed;
  try { parsed = JSON.parse(typeof args === "string" ? args : ""); }
  catch (e) { return { ok: false, reason: e?.name === "SyntaxError" ? "syntax" : "syntax" }; }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { ok: false, reason: "shape" };
  if (call.name === wireToolName) {
    if (typeof parsed.tool !== "string" || !parsed.tool || !Object.hasOwn(parsed, "arguments") || !parsed.arguments || typeof parsed.arguments !== "object" || Array.isArray(parsed.arguments)) return { ok: false, reason: "shape" };
  }
  return { ok: true };
}

/** Is every tool call's argument JSON in this buffered response parseable (and
 *  an execute wrapper shaped like one)? Empty tool lists pass. */
export function inspectToolResponse(text, contentType, wireToolName = "execute") {
  const calls = collectToolCalls(text, contentType);
  let invalidCount = 0;
  const reasons = new Set();
  for (const call of calls) {
    const r = checkOneToolCall(call, wireToolName);
    if (!r.ok) { invalidCount++; reasons.add(r.reason); }
  }
  return { ok: invalidCount === 0, toolCallCount: calls.length, invalidCount, reasons: [...reasons] };
}

const JSON_ESCAPES = new Set(['"', "\\", "/", "b", "f", "n", "r", "t"]);

/** Conservatively repair a malformed JSON string: escape bare control
 *  characters inside strings and double an invalid backslash escape (so
 *  `\*` keeps its literal backslash: `\\*`). Valid JSON is returned as null
 *  (nothing to repair); anything still unparseable is returned as null. */
export function repairJsonText(text) {
  if (typeof text !== "string") return null;
  try { JSON.parse(text); return null; } catch {}
  let out = "";
  let inString = false;
  let changed = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (!inString) {
      out += ch;
      if (ch === '"') inString = true;
      continue;
    }
    if (ch === '"') { out += ch; inString = false; continue; }
    if (ch === "\\") {
      const next = text[i + 1];
      if (next === undefined) { out += "\\\\"; changed = true; continue; }
      if (next === "u") {
        if (/^[0-9a-fA-F]{4}$/.test(text.slice(i + 2, i + 6))) {
          out += text.slice(i, i + 6);
          i += 5;
          continue;
        }
        out += "\\\\";
        changed = true;
        continue;
      }
      if (JSON_ESCAPES.has(next)) { out += ch + next; i++; continue; }
      out += "\\\\";
      changed = true;
      continue;
    }
    const code = ch.charCodeAt(0);
    if (code < 0x20) {
      if (ch === "\n") out += "\\n";
      else if (ch === "\r") out += "\\r";
      else if (ch === "\t") out += "\\t";
      else if (ch === "\b") out += "\\b";
      else if (ch === "\f") out += "\\f";
      else out += `\\u${code.toString(16).padStart(4, "0")}`;
      changed = true;
      continue;
    }
    out += ch;
  }
  if (!changed) return null;
  try { JSON.parse(out); } catch { return null; }
  return out;
}

function repairCallArguments(args) {
  if (typeof args !== "string") return { ok: false, repaired: false };
  try { JSON.parse(args); return { ok: true, repaired: false }; } catch {}
  const fixed = repairJsonText(args);
  return fixed === null ? { ok: false, repaired: false } : { ok: true, repaired: true, text: fixed };
}

function repairJsonValue(value) {
  let repairedCount = 0;
  let failed = false;
  const holders = [];
  if (value && typeof value === "object") {
    if (Array.isArray(value.choices)) for (const choice of value.choices) holders.push(choice?.message, choice?.delta);
    holders.push(value.message, value);
  }
  for (const holder of holders) {
    if (!holder || !Array.isArray(holder.tool_calls)) continue;
    for (const call of holder.tool_calls) {
      const fn = call?.function;
      if (!fn || typeof fn.arguments !== "string") continue;
      const r = repairCallArguments(fn.arguments);
      if (!r.ok) { failed = true; continue; }
      if (r.repaired) { fn.arguments = r.text; repairedCount++; }
    }
  }
  return failed ? null : { value, repairedCount };
}

function repairBufferedSse(text) {
  const parts = text.split(/(\r?\n\r?\n)/);
  const acc = new Map();
  const parsed = new Map();
  for (let i = 0; i < parts.length; i += 2) {
    const value = sseBlockValue(parts[i]);
    if (!value) continue;
    parsed.set(i, value);
    for (let ci = 0; ci < (value.choices?.length ?? 0); ci++) {
      const holder = value.choices[ci]?.delta ?? value.choices[ci]?.message;
      if (!holder || !Array.isArray(holder.tool_calls)) continue;
      for (const tc of holder.tool_calls) {
        if (!tc || typeof tc !== "object") continue;
        const fn = tc.function && typeof tc.function === "object" ? tc.function : null;
        if (!fn || typeof fn.arguments !== "string") continue;
        const key = `${ci}:${tc.index ?? 0}`;
        const cur = acc.get(key) ?? { args: "", argFns: [] };
        cur.args += fn.arguments;
        cur.argFns.push({ idx: i, fn });
        acc.set(key, cur);
      }
    }
  }
  let repairedCount = 0;
  const dirty = new Set();
  for (const cur of acc.values()) {
    const r = repairCallArguments(cur.args);
    if (!r.ok) return null;
    if (!r.repaired) continue;
    repairedCount++;
    cur.argFns[0].fn.arguments = r.text;
    for (let k = 1; k < cur.argFns.length; k++) cur.argFns[k].fn.arguments = "";
    for (const e of cur.argFns) dirty.add(e.idx);
  }
  if (!repairedCount) return null;
  for (const i of dirty) {
    const lines = parts[i].split(/\r?\n/);
    let replaced = false;
    for (let k = 0; k < lines.length; k++) {
      if (lines[k].startsWith("data:")) {
        if (!replaced) { lines[k] = `data: ${JSON.stringify(parsed.get(i))}`; replaced = true; }
      }
    }
    parts[i] = lines.join("\n");
  }
  return { text: parts.join(""), repairedCount };
}

/** Repair malformed tool-call arguments in a buffered response, then re-check
 *  every call with inspectToolResponse (JSON.parse + execute shape). Returns
 *  ok:false when nothing was repairable or the repaired response is still not
 *  deliverable. */
export function repairToolResponse(text, contentType, wireToolName = "execute") {
  let repaired = null;
  if (isSseType(contentType)) repaired = repairBufferedSse(text);
  else if (isJsonType(contentType)) {
    let value;
    try { value = JSON.parse(text); } catch { value = undefined; }
    if (value !== undefined) {
      const r = repairJsonValue(value);
      if (r && r.repairedCount > 0) repaired = { text: JSON.stringify(r.value), repairedCount: r.repairedCount };
    }
  }
  if (!repaired) return { ok: false, text, repairedCount: 0 };
  const verdict = inspectToolResponse(repaired.text, contentType, wireToolName);
  if (!verdict.ok) return { ok: false, text, repairedCount: 0 };
  return { ok: true, text: repaired.text, repairedCount: repaired.repairedCount, verdict };
}

function sseBlockValue(block) {
  const payload = block.split(/\r?\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).join("\n").trim();
  if (!payload || payload === "[DONE]") return null;
  try { return JSON.parse(payload); } catch { return null; }
}

/** SSE variant of the buffered rewrite: argument fragments arrive across
 *  several deltas, so calls are reassembled by (choice,index) first and the
 *  complete argument JSON is then renamed/rewritten in its first fragment. */
function transformBufferedSse(text, wireToolName, direct) {
  const parts = text.split(/(\r?\n\r?\n)/);
  const acc = new Map();
  const parsed = new Map();
  for (let i = 0; i < parts.length; i += 2) {
    const value = sseBlockValue(parts[i]);
    if (!value) continue;
    parsed.set(i, value);
    for (let ci = 0; ci < (value.choices?.length ?? 0); ci++) {
      const holder = value.choices[ci]?.delta ?? value.choices[ci]?.message;
      if (!holder || !Array.isArray(holder.tool_calls)) continue;
      for (const tc of holder.tool_calls) {
        if (!tc || typeof tc !== "object") continue;
        const fn = tc.function && typeof tc.function === "object" ? tc.function : null;
        if (!fn) continue;
        const key = `${ci}:${tc.index ?? 0}`;
        const cur = acc.get(key) ?? { name: "", args: "", nameFns: [], argFns: [] };
        if (typeof fn.name === "string" && fn.name) { cur.name = fn.name; cur.nameFns.push({ idx: i, fn }); }
        if (typeof fn.arguments === "string") { cur.args += fn.arguments; cur.argFns.push({ idx: i, fn }); }
        acc.set(key, cur);
      }
    }
  }
  const dirty = new Set();
  for (const cur of acc.values()) {
    let newName = cur.name;
    let newArgs;
    if (cur.name === wireToolName) {
      try {
        const wrapped = JSON.parse(cur.args);
        if (wrapped && typeof wrapped === "object" && !Array.isArray(wrapped) && typeof wrapped.tool === "string" && wrapped.tool) {
          newName = wrapped.tool;
          newArgs = JSON.stringify(parseArguments(wrapped.arguments));
        }
      } catch {}
    } else if (direct) {
      const target = WIRE_DIRECT.get(cur.name);
      if (target) {
        newName = target.name;
        if (target.params) newArgs = mapArgsJson(cur.args, target.params);
      }
    }
    if (newName !== cur.name) for (const e of cur.nameFns) { e.fn.name = newName; dirty.add(e.idx); }
    if (newArgs !== undefined && cur.argFns.length) {
      cur.argFns[0].fn.arguments = newArgs;
      for (let k = 1; k < cur.argFns.length; k++) cur.argFns[k].fn.arguments = "";
      for (const e of cur.argFns) dirty.add(e.idx);
    }
  }
  for (const i of dirty) {
    const lines = parts[i].split(/\r?\n/);
    let replaced = false;
    for (let k = 0; k < lines.length; k++) {
      if (lines[k].startsWith("data:")) {
        if (!replaced) { lines[k] = `data: ${JSON.stringify(parsed.get(i))}`; replaced = true; }
      }
    }
    parts[i] = lines.join("\n");
  }
  return parts.join("");
}

/** Rewrite a buffered (whole-body) tool response: direct wire names back to
 *  their DSH name/parameters, and execute wrappers back to the original. */
export function transformBufferedToolResponse(text, contentType, wireToolName, direct = false) {
  if (isSseType(contentType)) return transformBufferedSse(text, wireToolName, direct);
  if (isJsonType(contentType)) {
    try {
      const value = JSON.parse(text);
      if (unwrapToolCalls(value, wireToolName, direct)) return JSON.stringify(value);
    } catch {}
    return text;
  }
  return text;
}

/** Read a response body fully, honouring the caller's AbortSignal (a
 *  downstream cancel must stop the read rather than leak an upstream stream). */
export async function readResponseText(response, signal) {
  if (!response?.body) return "";
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let out = "";
  let aborted = null;
  const onAbort = () => {
    aborted = signal?.reason instanceof Error ? signal.reason : new DOMException("This operation was aborted", "AbortError");
    try { reader.cancel(aborted); } catch {}
  };
  if (signal) {
    if (signal.aborted) {
      try { await reader.cancel(signal.reason); } catch {}
      throw signal.reason instanceof Error ? signal.reason : new DOMException("This operation was aborted", "AbortError");
    }
    signal.addEventListener("abort", onAbort, { once: true });
  }
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      out += decoder.decode(value, { stream: true });
    }
    out += decoder.decode();
    if (aborted) throw aborted;
    return out;
  } finally {
    signal?.removeEventListener("abort", onAbort);
  }
}

function responseFromText(response, text) {
  const headers = new Headers(response.headers);
  headers.delete("content-length");
  headers.delete("content-encoding");
  return new Response(text, { status: response.status, statusText: response.statusText, headers });
}

/** Run a tool-carrying request: buffer each 2xx response, validate every tool
 *  call's argument JSON, and retry upstream (a fresh send() -> new ses_) a
 *  bounded number of times. Only the final attempt's text is returned; a
 *  failed attempt is never shown. A non-2xx response is returned untouched
 *  (existing 429/5xx semantics); an exhausted or aborted read keeps its
 *  original error. */
export async function guardToolResponse(send, { maxRetries = 0, wireToolName = "execute", signal, onEvent, direct = false } = {}) {
  const budget = Math.max(0, Number.isFinite(Number(maxRetries)) ? Number(maxRetries) : 0);
  let retries = 0;
  for (;;) {
    const response = await send();
    if (!response || response.status < 200 || response.status >= 300) return { response, attempts: retries + 1 };
    const contentType = response.headers.get("content-type") || "";
    if (!response.body) return { response, attempts: retries + 1 };
    let text;
    try {
      text = await readResponseText(response, signal);
    } catch (error) {
      if (signal?.aborted) throw error;
      onEvent?.({ type: "stream_error", attempt: retries + 1, error: error?.name || "Error" });
      if (retries < budget) {
        retries++;
        onEvent?.({ type: "retry", attempt: retries, reason: "stream_error" });
        continue;
      }
      throw error;
    }
    const verdict = inspectToolResponse(text, contentType, wireToolName);
    if (verdict.ok) {
      const out = transformBufferedToolResponse(text, contentType, wireToolName, direct);
      if (retries > 0) onEvent?.({ type: "recovered", attempts: retries + 1 });
      return { response: responseFromText(response, out), attempts: retries + 1, verdict };
    }
    const malformedEvent = { type: "malformed", attempt: retries + 1, invalidCount: verdict.invalidCount, reasons: verdict.reasons };
    const repaired = repairToolResponse(text, contentType, wireToolName);
    if (repaired.ok) {
      onEvent?.({ ...malformedEvent, repaired: true });
      onEvent?.({ type: "repaired", attempt: retries + 1, repairedCount: repaired.repairedCount });
      const out = transformBufferedToolResponse(repaired.text, contentType, wireToolName, direct);
      return { response: responseFromText(response, out), attempts: retries + 1, verdict: repaired.verdict, repaired: true };
    }
    onEvent?.(malformedEvent);
    if (retries < budget) {
      retries++;
      onEvent?.({ type: "retry", attempt: retries, reason: "invalid_json" });
      continue;
    }
    onEvent?.({ type: "exhausted", attempts: retries + 1, invalidCount: verdict.invalidCount, reasons: verdict.reasons });
    const out = transformBufferedToolResponse(text, contentType, wireToolName, direct);
    return { response: responseFromText(response, out), attempts: retries + 1, verdict, exhausted: true };
  }
}
