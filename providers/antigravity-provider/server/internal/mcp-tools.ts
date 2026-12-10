/** Tool exposure for the opt-in Paseo MCP lazy proxy. Pure logic, no I/O. */

export const TOOL_SEARCH = "tool_search";
export const TOOL_CALL = "tool_call";

export interface McpTool {
  name: string;
  description?: string;
  inputSchema?: unknown;
  [key: string]: unknown;
}

// Provisional limits pending real agy comparisons. JSON bytes only approximate the
// eager schema cost; they are not billed tokens.
export const DIRECT_BUDGET_BYTES = 16_000;
// Antigravity truncates large inline MCP results; stay under that so schemas survive.
const SEARCH_RESULT_BYTES = 8_000;
const SEARCH_MAX_RESULTS = 10;
const NAME_INDEX_BYTES = 2_000;

// The character set and length MCP recommends for tool names.
const TOOL_NAME = /^[A-Za-z0-9_.-]{1,128}$/u;

const bytes = (value: unknown) =>
  Buffer.byteLength(JSON.stringify(value) ?? "", "utf8");
export const isMetaTool = (name: unknown) =>
  name === TOOL_SEARCH || name === TOOL_CALL;

/**
 * Another configured MCP server whose name makes agy's wire name for a meta-tool ambiguous:
 * `mcp_paseo_tool_call` is `paseo` + `tool_call`, but also `paseo_tool` + `call`.
 */
export const ambiguousServer = (names: readonly string[]) =>
  names.find(
    (name) =>
      name !== "paseo" &&
      [TOOL_SEARCH, TOOL_CALL].some((tool) =>
        `paseo_${tool}`.startsWith(`${name}_`),
      ),
  );

export interface Exposure {
  /** What agy lists: the direct tools followed by the two meta-tools. */
  tools: McpTool[];
  direct: string[];
  deferred: number;
  /** Configured names that exist upstream but did not fit the direct budget. */
  overflow: string[];
  /** Upstream tools hidden because the session's meta-tools own their names. */
  shadowed: string[];
}

function nameIndex(names: readonly string[]): string {
  const listed: string[] = [];
  for (const name of names) {
    if (
      Buffer.byteLength([...listed, name].join(", "), "utf8") > NAME_INDEX_BYTES
    )
      break;
    listed.push(name);
  }
  const rest = names.length - listed.length;
  return (
    listed.join(", ") +
    (rest > 0 ? ` (+${rest} more; search to find them)` : "")
  );
}

function metaTools(deferred: readonly string[]): McpTool[] {
  return [
    {
      name: TOOL_SEARCH,
      title: "Search Paseo tools",
      description:
        "Find Paseo tools that are not listed directly and get their input schemas. " +
        "Search by exact tool name or by keywords for the purpose, then run the tool with tool_call." +
        (deferred.length
          ? ` Tools reachable this way: ${nameIndex(deferred)}.`
          : ""),
      inputSchema: {
        type: "object",
        properties: {
          query: {
            type: "string",
            description: "Exact tool name or keywords.",
          },
        },
        required: ["query"],
      },
    },
    {
      name: TOOL_CALL,
      title: "Call Paseo tool",
      description:
        "Run a Paseo tool by exact name. Get its input schema from tool_search first, " +
        "then pass the name and an arguments object that matches that schema.",
      inputSchema: {
        type: "object",
        properties: {
          name: { type: "string", description: "Exact Paseo tool name." },
          arguments: {
            type: "object",
            description: "Arguments object for that tool.",
          },
        },
        required: ["name"],
      },
    },
  ];
}

/**
 * Direct tools are chosen in configured order and listed in upstream order.
 *
 * The proxy only runs for a session whose upstream had no tool named like a meta-tool when
 * it started, so those names are the meta-tools' for the session's life. An upstream tool
 * that takes one later is hidden rather than changing what the name means mid-session.
 */
export function expose(
  all: readonly McpTool[],
  directNames: readonly string[],
  budget = DIRECT_BUDGET_BYTES,
): Exposure {
  const upstream = all.filter((tool) => !isMetaTool(tool.name));
  const byName = new Map(upstream.map((tool) => [tool.name, tool]));
  const chosen = new Set<string>();
  const overflow: string[] = [];
  let used = 0;
  for (const name of directNames) {
    const tool = byName.get(name);
    if (!tool || chosen.has(name)) continue;
    const size = bytes(tool);
    if (used + size > budget) {
      overflow.push(name);
      continue;
    }
    used += size;
    chosen.add(name);
  }
  const direct = upstream.filter((tool) => chosen.has(tool.name));
  const deferred = upstream
    .filter((tool) => !chosen.has(tool.name))
    .map((tool) => tool.name);
  return {
    tools: [...direct, ...metaTools(deferred)],
    direct: direct.map((tool) => tool.name),
    deferred: deferred.length,
    overflow,
    shadowed: all
      .filter((tool) => isMetaTool(tool.name))
      .map((tool) => tool.name),
  };
}

export interface SearchResult {
  tools: Array<{ name: string; description: string; inputSchema?: unknown }>;
  /** Matches listed without their schema; search for one by exact name to get it. */
  schemaOmitted?: string[];
  /** Tool names to retry with, sent only when nothing matched. */
  available?: string[];
}

/** Searches every upstream tool, including the direct ones agy may have dropped. */
export function searchTools(
  upstream: readonly McpTool[],
  query: string,
): SearchResult {
  const whole = query.trim();
  const terms = whole
    .toLowerCase()
    .split(/[^a-z0-9_]+/u)
    .filter(Boolean);
  const found = upstream
    .map((tool) => {
      const name = tool.name.toLowerCase();
      const description = (tool.description ?? "").toLowerCase();
      let score = 0;
      for (const term of terms) {
        if (term === name) score += 100;
        else if (name.includes(term)) score += 3;
        else if (description.includes(term)) score += 1;
      }
      // The whole query naming a tool outranks any score: its exact spelling first, then
      // the same name in another case. This also covers names the term split breaks up.
      const exact =
        whole === tool.name ? 2 : whole.toLowerCase() === name ? 1 : 0;
      return { tool, score, exact };
    })
    .filter((match) => match.exact > 0 || match.score > 0)
    .sort((a, b) => b.exact - a.exact || b.score - a.score)
    .slice(0, SEARCH_MAX_RESULTS);
  if (!found.length) {
    const available: string[] = [];
    for (const tool of upstream) {
      if (
        bytes({ tools: [], available: [...available, tool.name] }) >
        SEARCH_RESULT_BYTES
      )
        break;
      available.push(tool.name);
    }
    return { tools: [], available };
  }
  // The best match always carries its schema, whatever its size, so an exact-name search
  // can always retrieve one. Later matches give way to the result budget.
  const tools: SearchResult["tools"] = [];
  const schemaOmitted: string[] = [];
  for (const [index, { tool }] of found.entries()) {
    const description = tool.description ?? "";
    const full = {
      name: tool.name,
      description,
      inputSchema: tool.inputSchema,
    };
    if (
      index === 0 ||
      bytes({ tools: [...tools, full], schemaOmitted }) <= SEARCH_RESULT_BYTES
    ) {
      tools.push(full);
      continue;
    }
    const compact = { name: tool.name, description };
    if (
      bytes({
        tools: [...tools, compact],
        schemaOmitted: [...schemaOmitted, tool.name],
      }) > SEARCH_RESULT_BYTES
    )
      break;
    tools.push(compact);
    schemaOmitted.push(tool.name);
  }
  return schemaOmitted.length ? { tools, schemaOmitted } : { tools };
}

export type ParsedCall =
  { name: string; arguments: Record<string, unknown> } | { error: string };

/**
 * The single reading of a `tool_call` input. The approval card and the proxy both use it,
 * so what is shown for approval is exactly what gets forwarded.
 *
 * agy reserves `toolSummary`: it adds one beside every tool's arguments, never sends it to
 * the tool, and Paseo hides it. The same holds for one inside `arguments`, so a proxied
 * call delivers exactly what a direct call of that tool would.
 */
export function parseCall(input: unknown): ParsedCall {
  const args =
    input !== null && typeof input === "object" && !Array.isArray(input)
      ? (input as Record<string, unknown>)
      : {};
  const name = typeof args.name === "string" ? args.name.trim() : "";
  if (!name)
    return { error: "tool_call requires the exact tool name in `name`." };
  if (isMetaTool(name))
    return { error: `Cannot run '${name}' through tool_call.` };
  if (!TOOL_NAME.test(name))
    return { error: "tool_call cannot run a tool with that name." };
  const target = args.arguments;
  if (target === undefined || target === null) return { name, arguments: {} };
  if (typeof target !== "object" || Array.isArray(target))
    return { error: "tool_call `arguments` must be a JSON object." };
  const { toolSummary: _summary, ...forwarded } = target as Record<
    string,
    unknown
  >;
  return { name, arguments: forwarded };
}

/** The target must be one of this session's current upstream tools, never a meta-tool. */
export function resolveCall(
  upstream: readonly McpTool[],
  input: unknown,
): ParsedCall {
  const call = parseCall(input);
  if ("error" in call || upstream.some((tool) => tool.name === call.name))
    return call;
  return {
    error: `Unknown Paseo tool '${call.name}'. Use tool_search to find the exact name.`,
  };
}
