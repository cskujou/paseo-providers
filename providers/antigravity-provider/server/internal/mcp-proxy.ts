import { randomBytes, timingSafeEqual } from "node:crypto";
import {
  createServer,
  request,
  type ClientRequest,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type OutgoingHttpHeaders,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { StringDecoder } from "node:string_decoder";
import {
  expose,
  isMetaTool,
  resolveCall,
  searchTools,
  TOOL_SEARCH,
  type Exposure,
  type McpTool,
} from "./mcp-tools.js";

const MAX_BODY = 16 * 1024 * 1024;
const MAX_PAGES = 50;
const PATH = "/mcp";
const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);
const HOP_BY_HOP = [
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
];
// Besides per-hop headers, each side's own credentials never cross the proxy.
const REQUEST_DROPPED = [
  ...HOP_BY_HOP,
  "host",
  "expect",
  "content-length",
  // Without this the upstream may compress the tools/list body the proxy rewrites.
  "accept-encoding",
  "authorization",
];

const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

/** Headers that may cross the proxy: not per-hop, and not named by `Connection`. */
function forwardable(
  headers: IncomingHttpHeaders,
  dropped: readonly string[],
): OutgoingHttpHeaders {
  const skip = new Set([
    ...dropped,
    ...String(headers.connection ?? "")
      .toLowerCase()
      .split(",")
      .map((token) => token.trim())
      .filter(Boolean),
  ]);
  const out: OutgoingHttpHeaders = {};
  for (const [key, value] of Object.entries(headers))
    if (value !== undefined && !skip.has(key)) out[key] = value;
  return out;
}

/**
 * Paseo's own injected server, recognized by the daemon's own rule (HTTP, path `/mcp/agents`)
 * plus a loopback check. This is a shape match, not a provenance mark: the host does not tell
 * a plugin which server it injected. Any other server of that name passes through untouched.
 */
export function paseoUpstream(name: string, server: unknown): URL | undefined {
  const config = record(server);
  if (
    name !== "paseo" ||
    config.type !== "http" ||
    typeof config.url !== "string"
  )
    return;
  try {
    const url = new URL(config.url);
    return url.protocol === "http:" &&
      url.pathname === "/mcp/agents" &&
      LOOPBACK.has(url.hostname)
      ? url
      : undefined;
  } catch {
    return;
  }
}

export interface McpProxyOptions {
  upstream: URL;
  /** The session's own upstream headers. Held in memory only, never logged. */
  headers?: Readonly<Record<string, string>>;
  directTools: readonly string[];
  /** Tool names and counts only. */
  onExposure?: (exposure: Omit<Exposure, "tools">) => void;
  /** Called once, when upstream tools first have to be hidden behind the meta-tools. */
  onShadowed?: (names: string[]) => void;
  listTimeoutMs?: number;
  /** Aborting it stops a proxy that has not finished starting; `createMcpProxy` then rejects. */
  signal?: AbortSignal;
}

export interface McpProxy {
  readonly url: string;
  readonly headers: Record<string, string>;
  close(): Promise<void>;
}

/** The upstream already has tools named like the meta-tools, so no proxy is started. */
export class MetaToolCollision extends Error {
  constructor(readonly names: string[]) {
    super("A Paseo tool is already named like a meta-tool.");
  }
}

interface ListTemplate {
  headers: IncomingHttpHeaders;
  params: Record<string, unknown>;
}

/** Carries an upstream JSON-RPC error reply when there is one to relay. */
class UpstreamError extends Error {
  constructor(readonly reply?: Record<string, unknown>) {
    super("Paseo MCP upstream request failed.");
  }
}
class TooLarge extends Error {}

function readBody(stream: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    stream.on("data", (chunk: Buffer) => {
      size += chunk.length;
      // Drain without keeping: the sender reads the refusal only once it has finished writing.
      if (size > MAX_BODY) chunks.length = 0;
      else chunks.push(chunk);
    });
    stream.once("end", () =>
      size > MAX_BODY ? reject(new TooLarge()) : resolve(Buffer.concat(chunks)),
    );
    stream.once("error", reject);
    stream.once("close", () => reject(new Error("MCP connection closed.")));
  });
}

/**
 * Reads the JSON-RPC reply with this id. An SSE reply is taken as soon as its event arrives;
 * the upstream may keep that stream open afterwards.
 */
function readReply(
  incoming: IncomingMessage,
  id: string,
): Promise<Record<string, unknown> | undefined> {
  const sse = String(incoming.headers["content-type"] ?? "").includes(
    "text/event-stream",
  );
  const match = (candidate: string) => {
    if (!candidate) return;
    try {
      const reply = record(JSON.parse(candidate));
      if (reply.id === id) return reply;
    } catch {
      /* a malformed event is not the reply */
    }
  };
  return new Promise((resolve, reject) => {
    const decoder = new StringDecoder("utf8");
    let text = "";
    let size = 0;
    let settled = false;
    const settle = (reply?: Record<string, unknown>, error?: unknown) => {
      if (settled) return;
      settled = true;
      if (error) reject(error);
      else resolve(reply);
      incoming.destroy();
    };
    let data: string[] = [];
    let afterCr = false;
    const scan = (final: boolean) => {
      if (!sse) return final ? match(text) : undefined;
      // Line by line: SSE lines end in CRLF, LF or a lone CR, in any mix, and an empty
      // line ends the event.
      for (;;) {
        // A CR ends its line at once, so an event that ends in one is not held back waiting
        // for more; an LF that follows, even in a later chunk, is the rest of that line end.
        if (afterCr && text) {
          afterCr = false;
          if (text[0] === "\n") text = text.slice(1);
        }
        const end = text.search(/[\r\n]/u);
        if (end < 0) break;
        const line = text.slice(0, end);
        afterCr = text[end] === "\r";
        text = text.slice(end + 1);
        if (line.startsWith("data:"))
          data.push(line.slice(5).replace(/^ /u, ""));
        else if (line === "") {
          const reply = match(data.join("\n"));
          data = [];
          if (reply) return reply;
        }
      }
      if (final)
        return match(
          [
            ...data,
            ...(text.startsWith("data:")
              ? [text.slice(5).replace(/^ /u, "")]
              : []),
          ].join("\n"),
        );
    };
    incoming.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY) return settle(undefined, new UpstreamError());
      text += decoder.write(chunk);
      const reply = scan(false);
      if (reply) settle(reply);
    });
    incoming.once("end", () => {
      text += decoder.end();
      settle(scan(true));
    });
    incoming.once("error", (error) => settle(undefined, error));
    incoming.once("close", () => settle());
  });
}

function json(
  res: ServerResponse,
  status: number,
  body: unknown,
  headers: OutgoingHttpHeaders = {},
) {
  if (res.destroyed || res.headersSent) return;
  const text = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(text),
    ...headers,
  });
  res.end(text);
}

const rpcError = (
  res: ServerResponse,
  status: number,
  id: unknown,
  code: number,
  message: string,
) =>
  json(res, status, {
    jsonrpc: "2.0",
    id: id ?? null,
    error: { code, message },
  });

/**
 * One loopback HTTP proxy per session. It rewrites the tools/list result and routes the two
 * meta-tools; every other message is streamed to the session's own upstream unchanged, which
 * applies the session's own tool policy exactly as it does without the proxy. It keeps no
 * tool cache: each meta-tool call re-reads the session's current upstream list, so a
 * `tool_call` can never reach a tool the session could not already call.
 *
 * Before it listens, it reads the upstream list once itself. If a tool there is already
 * named like a meta-tool it throws `MetaToolCollision` and the session stays unproxied.
 * Otherwise the two names are the meta-tools' for as long as the proxy lives: from before
 * agy is told its address, so no approval can ever be shown under another meaning.
 */
export async function createMcpProxy(
  options: McpProxyOptions,
): Promise<McpProxy> {
  const inflight = new Set<ClientRequest>();
  // Whoever starts a proxy can abandon it: nothing is left reading or listening.
  const abandon = () => {
    for (const upstream of inflight) upstream.destroy();
  };
  options.signal?.addEventListener("abort", abandon, { once: true });
  try {
    return await startMcpProxy(options, inflight);
  } finally {
    // The signal only matters until the proxy has started or failed to.
    options.signal?.removeEventListener("abort", abandon);
  }
}

async function startMcpProxy(
  options: McpProxyOptions,
  inflight: Set<ClientRequest>,
): Promise<McpProxy> {
  const host = options.upstream.hostname === "[::1]" ? "::1" : "127.0.0.1";
  const upstreamHost = options.upstream.hostname.replace(/^\[|\]$/gu, "");
  const upstreamPath = options.upstream.pathname + options.upstream.search;
  const expected = Buffer.from(
    `Bearer ${randomBytes(32).toString("base64url")}`,
  );
  // agy's own last tools/list request once it has made one, else the proxy's first read.
  let lastList: ListTemplate | undefined;
  let shadowReported = false;
  let sequence = 0;
  // The signal only matters until the proxy has started; after that its owner closes it.
  let starting = true;
  const abandoned = () => starting && options.signal?.aborted === true;
  /** Upstream tools that took a meta-tool name after the session started stay hidden. */
  const reportShadowed = (names: string[]) => {
    if (!names.length || shadowReported) return;
    shadowReported = true;
    options.onShadowed?.(names);
  };

  /** Sends exactly once. Nothing here retries, so a side-effecting call cannot repeat. */
  const send = (
    res: ServerResponse | undefined,
    method: string,
    headers: IncomingHttpHeaders,
    body: Buffer,
    overrides: Record<string, string> = {},
  ): { abort(error?: Error): void; response: Promise<IncomingMessage> } => {
    const out = forwardable(headers, REQUEST_DROPPED);
    for (const [key, value] of Object.entries(options.headers ?? {}))
      out[key.toLowerCase()] = value;
    Object.assign(out, overrides);
    if (body.length) out["content-length"] = body.length;
    let upstream: ClientRequest;
    try {
      upstream = request({
        host: upstreamHost,
        port: options.upstream.port,
        path: upstreamPath,
        method,
        headers: out,
        // No pooled sockets: sessions never share an upstream connection.
        agent: false,
      });
    } catch (error) {
      // For example a header value Node refuses to send. Every caller handles the rejection.
      return { abort() {}, response: Promise.reject(error) };
    }
    const response = new Promise<IncomingMessage>((resolve, reject) => {
      upstream.once("response", resolve);
      upstream.once("error", reject);
    });
    inflight.add(upstream);
    upstream.once("close", () => inflight.delete(upstream));
    // A cancelled or disconnected agy request reaches the upstream immediately.
    res?.once("close", () => upstream.destroy());
    upstream.end(body);
    return { abort: (error) => void upstream.destroy(error), response };
  };

  const pipe = (
    res: ServerResponse,
    method: string,
    headers: IncomingHttpHeaders,
    body: Buffer,
    id?: unknown,
    overrides?: Record<string, string>,
  ) => {
    send(res, method, headers, body, overrides)
      .response.then((incoming) => {
        res.writeHead(
          incoming.statusCode ?? 502,
          forwardable(incoming.headers, HOP_BY_HOP),
        );
        // A subscription stream may send nothing for a long time after its headers.
        res.flushHeaders();
        incoming.once("error", () => res.destroy());
        incoming.pipe(res);
      })
      .catch(() => {
        if (res.headersSent) res.destroy();
        else
          rpcError(res, 502, id, -32603, "Paseo MCP upstream is unavailable.");
      });
  };

  const listPage = async (
    res: ServerResponse | undefined,
    template: ListTemplate,
    cursor: string | undefined,
    timeoutMs: number,
  ) => {
    const id = `paseo-mcp-proxy-${++sequence}`;
    const params =
      cursor === undefined ? template.params : { ...template.params, cursor };
    const { abort, response } = send(
      res,
      "POST",
      template.headers,
      Buffer.from(
        JSON.stringify({ jsonrpc: "2.0", id, method: "tools/list", params }),
      ),
    );
    const timer = setTimeout(() => abort(new Error("timeout")), timeoutMs);
    try {
      const incoming = await response;
      if (incoming.statusCode !== 200) {
        incoming.destroy();
        throw new UpstreamError();
      }
      const reply = await readReply(incoming, id);
      if (!reply) throw new UpstreamError();
      if (reply.error !== undefined) throw new UpstreamError(reply);
      return record(reply.result);
    } catch (error) {
      throw error instanceof UpstreamError ? error : new UpstreamError();
    } finally {
      clearTimeout(timer);
    }
  };

  /** Every page or nothing, within one deadline: a partial list would silently hide tools. */
  const listAll = async (
    res: ServerResponse | undefined,
    template: ListTemplate,
    timeoutMs = options.listTimeoutMs ?? 30_000,
  ) => {
    const deadline = Date.now() + timeoutMs;
    const tools: McpTool[] = [];
    const seen = new Set<string>();
    let first: Record<string, unknown> | undefined;
    let cursor: string | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      const remaining = deadline - Date.now();
      // No page is requested once the deadline has passed or the start was abandoned.
      if (remaining <= 0 || abandoned()) break;
      const result = await listPage(res, template, cursor, remaining);
      if (!Array.isArray(result.tools)) throw new UpstreamError();
      first ??= result;
      for (const tool of result.tools) {
        if (typeof record(tool).name !== "string") throw new UpstreamError();
        tools.push(tool as McpTool);
      }
      const next = result.nextCursor;
      if (next === undefined || next === null || next === "")
        return { tools, first };
      // A cursor that is not a string, or that repeats, is a broken list, not its end.
      if (typeof next !== "string" || seen.has(next)) break;
      seen.add((cursor = next));
    }
    throw new UpstreamError();
  };

  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    if (req.headers.host !== authority || req.url !== PATH) {
      res.writeHead(404).end();
      return;
    }
    const given = Buffer.from(String(req.headers.authorization ?? ""));
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
      res.writeHead(401).end();
      return;
    }
    // Each upstream request made for this one adds a close listener.
    res.setMaxListeners(MAX_PAGES + 4);
    let body: Buffer;
    try {
      body = await readBody(req);
    } catch (error) {
      if (!(error instanceof TooLarge)) throw error;
      return rpcError(
        res,
        413,
        null,
        -32600,
        "MCP message exceeded the maximum size.",
      );
    }
    if (req.method !== "POST")
      return pipe(res, req.method ?? "GET", req.headers, body);
    let message: unknown;
    try {
      message = JSON.parse(body.toString("utf8"));
    } catch {
      return rpcError(res, 400, null, -32700, "Parse error.");
    }
    // A batch could carry a tools/call past the checks below.
    if (
      message === null ||
      typeof message !== "object" ||
      Array.isArray(message)
    )
      return rpcError(
        res,
        400,
        null,
        -32600,
        "The Paseo MCP proxy accepts one JSON-RPC message per request.",
      );
    const { id, method } = message as Record<string, unknown>;
    const params = record((message as Record<string, unknown>).params);
    if (method !== "tools/list" && method !== "tools/call")
      return pipe(res, "POST", req.headers, body, id);
    // Neither is a notification; one without an id is not a request this proxy can answer for.
    if (id === undefined)
      return rpcError(res, 400, null, -32600, `${method} needs a request id.`);

    if (method === "tools/list") {
      // The rewritten list is always a single page, so agy has no cursor to send back.
      if (params.cursor !== undefined)
        return rpcError(res, 200, id, -32602, "Unknown cursor.");
      lastList = { headers: req.headers, params };
      try {
        const { tools, first } = await listAll(res, lastList);
        const { tools: exposed, ...summary } = expose(
          tools,
          options.directTools,
        );
        reportShadowed(summary.shadowed);
        options.onExposure?.(summary);
        const { nextCursor: _next, ...result } = first;
        return json(res, 200, {
          jsonrpc: "2.0",
          id,
          result: { ...result, tools: exposed },
        });
      } catch (error) {
        // agy asked for this list, so the upstream's own error is its answer.
        return error instanceof UpstreamError && error.reply
          ? json(res, 200, { ...error.reply, id })
          : rpcError(
              res,
              200,
              id,
              -32603,
              "Paseo MCP proxy could not load the upstream tool list.",
            );
      }
    }

    // Any other name, listed directly or not, is the upstream's to accept or refuse.
    if (!isMetaTool(params.name))
      return pipe(res, "POST", req.headers, body, id);
    const toolResult = (text: string, isError = false) =>
      json(res, 200, {
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text }],
          ...(isError ? { isError: true } : {}),
          // Protocol revision 2026-07-28 requires it; older clients ignore it.
          ...(req.headers["mcp-method"] === undefined
            ? {}
            : { resultType: "complete" }),
        },
      });
    let tools: McpTool[];
    try {
      const all = (await listAll(res, lastList ?? ownList!)).tools;
      tools = all.filter((tool) => !isMetaTool(tool.name));
      reportShadowed(
        all.filter((tool) => isMetaTool(tool.name)).map((tool) => tool.name),
      );
    } catch {
      return rpcError(
        res,
        200,
        id,
        -32603,
        "Paseo MCP proxy could not load the upstream tool list.",
      );
    }
    if (params.name === TOOL_SEARCH) {
      const query = record(params.arguments).query;
      return toolResult(
        JSON.stringify(
          searchTools(tools, typeof query === "string" ? query : ""),
        ),
      );
    }
    const target = resolveCall(tools, params.arguments);
    if ("error" in target) return toolResult(target.error, true);
    return pipe(
      res,
      "POST",
      req.headers,
      Buffer.from(
        JSON.stringify({
          ...(message as object),
          params: { ...params, ...target },
        }),
      ),
      id,
      // The modern transport cross-checks this header against params.name.
      req.headers["mcp-name"] === undefined ? {} : { "mcp-name": target.name },
    );
  };

  // The proxy's own first read of the list, tried as the current protocol revision and
  // then as the handshake-era request; Paseo's stateless endpoint answers either.
  const json2026 = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
  };
  // It runs while the session waits to open, so both attempts share one shorter deadline.
  const preflightDeadline =
    Date.now() + Math.min(options.listTimeoutMs ?? 30_000, 5_000);
  let ownList: ListTemplate | undefined;
  for (const template of [
    {
      headers: {
        ...json2026,
        "mcp-method": "tools/list",
        "mcp-protocol-version": "2026-07-28",
      },
      params: {
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientInfo": {
            name: "better-paseo-antigravity",
            version: "1",
          },
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    },
    { headers: json2026, params: {} },
  ] satisfies ListTemplate[]) {
    const remaining = preflightDeadline - Date.now();
    if (remaining <= 0 || abandoned()) break;
    let tools: McpTool[];
    try {
      ({ tools } = await listAll(undefined, template, remaining));
    } catch {
      continue;
    }
    const taken = tools
      .filter((tool) => isMetaTool(tool.name))
      .map((tool) => tool.name);
    if (taken.length) throw new MetaToolCollision(taken);
    ownList = template;
    break;
  }
  if (!ownList) throw new UpstreamError();

  const server = createServer((req, res) => {
    handle(req, res).catch(() => {
      if (res.headersSent) res.destroy();
      else rpcError(res, 500, null, -32603, "Paseo MCP proxy error.");
    });
  });
  // The owning transport closes the proxy; it must never keep the plugin process alive.
  server.unref();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, host, () => {
      server.off("error", reject);
      resolve();
    });
  });
  const { port } = server.address() as AddressInfo;
  const authority = host === "::1" ? `[::1]:${port}` : `127.0.0.1:${port}`;
  let closing: Promise<void> | undefined;
  const proxy: McpProxy = {
    url: `http://${authority}${PATH}`,
    headers: { Authorization: expected.toString() },
    close: () =>
      (closing ??= new Promise<void>((resolve) => {
        // One request failing to clean up must not keep the listener open.
        for (const upstream of inflight) {
          try {
            upstream.destroy();
          } catch {
            /* already gone */
          }
        }
        server.close(() => resolve());
        server.closeAllConnections();
      })),
  };
  if (abandoned()) {
    await proxy.close();
    throw new UpstreamError();
  }
  starting = false;
  return proxy;
}
