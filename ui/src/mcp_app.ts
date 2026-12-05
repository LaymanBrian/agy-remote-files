// The MCP Apps 2026-01-26 view protocol. The host still proxies core MCP
// methods such as tools/call; this is not the server's stdio connection.
type RecordValue = Record<string, unknown>;
type RequestId = number | string;
type Theme = "light" | "dark";
type StyleVariables = Record<string, string | undefined>;

interface Implementation extends RecordValue {
  name: string;
  version: string;
}

export interface McpUiHostContext extends RecordValue {
  theme?: Theme;
  styles?: { variables?: StyleVariables; css?: { fonts?: string } };
}

interface ToolResult extends RecordValue {
  content: { type: string; text?: string }[];
  isError?: boolean;
  structuredContent?: unknown;
}

interface RequestOptions {
  signal?: AbortSignal;
  timeout?: number;
}

interface Request {
  method: string;
  params?: RecordValue & { _meta?: RecordValue };
}

type Validator<T> = (result: RecordValue) => T;

interface PendingRequest {
  resolve: (result: RecordValue) => void;
  reject: (error: unknown) => void;
  resetOnProgress?: () => void;
}

const protocolVersion = "2026-01-26";
const cancelled = "notifications/cancelled";
const isObject = (value: unknown): value is RecordValue =>
  typeof value === "object" && value !== null && !Array.isArray(value) &&
  (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
const isId = (id: unknown): id is RequestId => typeof id === "string" || Number.isSafeInteger(id);
const isOptionalString = (value: unknown) => value === undefined || typeof value === "string";
const isOptionalObject = (value: unknown) => value === undefined || isObject(value);

// IDs we send are numeric. Inbound host requests keep their original ID instead.
function pendingId(value: unknown): number | undefined {
  if (typeof value === "string" && /^(?:0|[1-9]\d*)$/.test(value)) value = Number(value);
  if (typeof value === "number" && value >= 0 && Number.isSafeInteger(value)) return value;
}

function abortMessage(reason: unknown): string {
  try {
    return String(reason instanceof Error ? reason.message : reason);
  } catch {
    return "Aborted";
  }
}

// The view schema's finite set of host theme tokens (2026-01-26).
function hostStyleTokens(): string[] {
  const colors = "primary secondary tertiary inverse ghost info danger success warning disabled";
  const textSizes = "xs sm md lg";
  const headingSizes = "xs sm md lg xl 2xl 3xl";
  return [
    ["color-background-", colors], ["color-text-", colors], ["color-border-", colors],
    ["color-ring-", "primary secondary inverse info danger success warning"],
    ["font-", "sans mono"], ["font-weight-", "normal medium semibold bold"],
    ["font-text-", textSizes, "-size"], ["font-heading-", headingSizes, "-size"],
    ["font-text-", textSizes, "-line-height"], ["font-heading-", headingSizes, "-line-height"],
    ["border-radius-", "xs sm md lg xl full"], ["border-width-", "regular"], ["shadow-", "hairline sm md lg"],
  ].flatMap(([prefix, keys, suffix = ""]) => keys.split(" ").map(key => `--${prefix}${key}${suffix}`));
}

function parseHostCapabilities(raw: RecordValue): RecordValue {
  const capabilities: RecordValue = {};
  for (const key of ["experimental", "openLinks", "downloadFile", "serverTools", "serverResources",
    "logging", "sandbox", "updateModelContext", "message", "sampling"]) {
    const value = raw[key];
    if (value === undefined) continue;
    if (!isObject(value)) throw new Error("Invalid host capabilities");
    capabilities[key] = value;
  }
  return capabilities;
}

function rpcError(code: number | string, message: string, data?: unknown): Error {
  return Object.assign(new Error(message), {
    name: typeof code === "number" ? "ProtocolError" : "SdkError", code, data,
  });
}

function parseHostContext(context: RecordValue): McpUiHostContext {
  const { theme, styles } = context;
  if (theme !== undefined && theme !== "light" && theme !== "dark") {
    throw new Error("Invalid host theme");
  }
  if (styles === undefined) return context as McpUiHostContext;
  if (!isObject(styles) || !isOptionalObject(styles.variables) || !isOptionalObject(styles.css)) {
    throw new Error("Invalid host styles");
  }
  const parsed: NonNullable<McpUiHostContext["styles"]> = {};
  const variables = styles.variables;
  if (isObject(variables)) {
    const tokens = hostStyleTokens();
    for (const [key, value] of Object.entries(variables)) {
      if (!tokens.includes(key) || !isOptionalString(value)) throw new Error("Invalid host style variable");
    }
    parsed.variables = Object.fromEntries(tokens.map(key => [key, variables[key]])) as StyleVariables;
  }
  if (isObject(styles.css)) {
    const { fonts } = styles.css;
    if (fonts !== undefined && typeof fonts !== "string") throw new Error("Invalid host fonts");
    parsed.css = fonts === undefined ? {} : { fonts };
  }
  return { ...context, styles: parsed };
}

function parseToolResult(result: RecordValue): ToolResult {
  const { content = [], isError } = result;
  if (!Array.isArray(content) || !content.every(block => {
    if (!isObject(block)) return false;
    switch (block.type) {
      case "text": return typeof block.text === "string";
      case "image":
      case "audio": return typeof block.data === "string" && typeof block.mimeType === "string";
      case "resource_link": return typeof block.uri === "string" && typeof block.name === "string";
      case "resource": return isObject(block.resource) && typeof block.resource.uri === "string" &&
        (typeof block.resource.text === "string" || typeof block.resource.blob === "string");
      default: return false;
    }
  }) || (isError !== undefined && typeof isError !== "boolean")) {
    throw new Error("Invalid tool result");
  }
  return { ...result, content };
}

function fieldsAre(value: RecordValue, fields: readonly string[]): boolean {
  return Object.keys(value).every(key => fields.includes(key));
}

export class App {
  ontoolinput?: (params: { arguments?: RecordValue }) => void;
  ontoolresult?: (result: ToolResult) => void;
  onhostcontextchanged?: (context: McpUiHostContext) => void;
  onteardown?: (params: RecordValue, context: { mcpReq: { id: RequestId; signal: AbortSignal } }) =>
    RecordValue | Promise<RecordValue>;

  private connection?: { parent: Window };
  private nextId = 0;
  private hostInfo?: Implementation;
  private hostCapabilities?: RecordValue;
  private hostContext?: McpUiHostContext;
  private readonly pending = new Map<number, PendingRequest>();
  private readonly inbound = new Map<RequestId, AbortController>();
  private stopResize?: () => void;

  constructor(
    private readonly appInfo: Implementation,
    private readonly appCapabilities: RecordValue = {},
    private readonly options: { autoResize?: boolean } = { autoResize: true },
  ) {}

  async connect(): Promise<void> {
    if (this.connection) throw new Error("App is already connected. Call close() before connecting again.");
    const attempt = { parent: window.parent };
    this.connection = attempt;
    window.addEventListener("message", this.receive);
    try {
      const initialization = await this.request({
        method: "ui/initialize", params: {
          appInfo: this.appInfo, appCapabilities: this.appCapabilities, protocolVersion,
        },
      }, result => {
        const { protocolVersion, hostInfo, hostCapabilities, hostContext } = result;
        if (typeof protocolVersion !== "string" || !isObject(hostInfo) ||
            typeof hostInfo.name !== "string" || typeof hostInfo.version !== "string" ||
            !isObject(hostContext) || !isObject(hostCapabilities)) {
          throw new Error("Invalid host initialization");
        }
        return {
          hostInfo: hostInfo as Implementation, hostCapabilities: parseHostCapabilities(hostCapabilities),
          hostContext: parseHostContext(hostContext),
        };
      });
      if (this.connection !== attempt) throw rpcError("CONNECTION_CLOSED", "Connection closed");
      this.hostInfo = initialization.hostInfo;
      this.hostCapabilities = initialization.hostCapabilities;
      this.hostContext = initialization.hostContext;
      this.send({ method: "ui/notifications/initialized" });
      if (this.options.autoResize !== false) this.observeSize();
    } catch (error) {
      if (this.connection === attempt) this.close();
      throw error;
    }
  }

  getHostContext(): McpUiHostContext | undefined { return this.hostContext; }
  getHostCapabilities(): RecordValue | undefined { return this.hostCapabilities; }
  getHostVersion(): Implementation | undefined { return this.hostInfo; }

  callServerTool(params: { name: string; arguments?: RecordValue; _meta?: RecordValue }, options?: RequestOptions): Promise<ToolResult> {
    return this.sendRequest({ method: "tools/call", params }, parseToolResult, options, true);
  }

  updateModelContext(params: { content?: RecordValue[]; structuredContent?: RecordValue }): Promise<RecordValue> {
    return this.request({ method: "ui/update-model-context", params }, result => {
      if (!fieldsAre(result, ["_meta"])) throw new Error("Expected an empty result");
      return result;
    });
  }

  request<T>(req: Request, validator: Validator<T>, options?: RequestOptions): Promise<T>;
  request(req: Request, options?: RequestOptions): Promise<RecordValue>;
  request(req: Request, validator: undefined, options?: RequestOptions): Promise<RecordValue>;
  request<T>(
    req: Request, validatorOrOptions?: Validator<T> | RequestOptions, options?: RequestOptions,
  ): Promise<T | RecordValue> {
    if (typeof validatorOrOptions === "function") return this.sendRequest(req, validatorOrOptions, options);
    return this.sendRequest(req, result => result, validatorOrOptions ?? options);
  }

  close(): void {
    if (!this.connection) return;
    this.connection = undefined;
    window.removeEventListener("message", this.receive);
    this.stopResize?.();
    this.stopResize = undefined;
    const error = rpcError("CONNECTION_CLOSED", "Connection closed");
    for (const request of this.pending.values()) request.reject(error);
    for (const controller of this.inbound.values()) controller.abort(error);
    this.inbound.clear();
  }

  private send(message: RecordValue): void {
    if (!this.connection) throw new Error("Not connected");
    this.connection.parent.postMessage({ jsonrpc: "2.0", ...message }, "*");
  }

  private async sendRequest<T>(
    req: Request, validator: Validator<T>, options?: RequestOptions, progress = false,
  ): Promise<T> {
    if (!this.connection) throw new Error("Not connected");
    const { signal, timeout = 60_000 } = options ?? {};
    if (signal?.aborted) throw rpcError("REQUEST_TIMEOUT", abortMessage(signal.reason));
    const id = this.nextId++;
    const result = await new Promise<RecordValue>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout>;
      const cleanup = () => {
        this.pending.delete(id);
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      };
      const cancel = (reason: string, error: unknown) => {
        settleError(error);
        try {
          this.send({ method: cancelled, params: { requestId: id, reason } });
        } catch {
          // A transport send failure must not replace the original cancellation.
        }
      };
      const onAbort = () => {
        const reason = abortMessage(signal?.reason);
        cancel(reason, rpcError("REQUEST_TIMEOUT", reason));
      };
      const onTimeout = () => {
        const error = rpcError("REQUEST_TIMEOUT", "Request timed out", { timeout });
        cancel(String(error), error);
      };
      const reset = () => {
        clearTimeout(timer);
        timer = setTimeout(onTimeout, timeout);
      };
      const settleError = (error: unknown) => {
        cleanup();
        reject(error);
      };
      this.pending.set(id, {
        resolve: value => { cleanup(); resolve(value); },
        reject: settleError,
        resetOnProgress: progress ? reset : undefined,
      });
      signal?.addEventListener("abort", onAbort, { once: true });
      reset();
      try {
        this.send(progress ? {
          ...req, id, params: { ...req.params, _meta: { ...req.params?._meta, progressToken: id } },
        } : { ...req, id });
      } catch (error) {
        settleError(error);
      }
    });
    try {
      return validator(result);
    } catch (error) {
      throw rpcError("INVALID_RESULT", `Invalid result for ${req.method}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private receive = ({ source, data }: MessageEvent): void => {
    if (!this.connection || source !== this.connection.parent || !isObject(data) || data.jsonrpc !== "2.0") return;
    const { method, id, params, result, error } = data;
    if (typeof method === "string") {
      if (!fieldsAre(data, ["jsonrpc", "id", "method", "params"]) ||
          (id !== undefined && !isId(id)) ||
          (params !== undefined && (!isObject(params) || !isOptionalObject(params._meta)))) return;
      if (id !== undefined) void this.handleRequest(id, method);
      else this.handleNotification(method, (params ?? {}) as RecordValue);
    } else {
      const responseId = pendingId(id);
      const request = responseId === undefined ? undefined : this.pending.get(responseId);
      if (!request) return;
      if (isObject(result) && isOptionalObject(result._meta) && fieldsAre(data, ["jsonrpc", "id", "result"])) {
        request.resolve(result);
      } else if (isObject(error) && typeof error.code === "number" && Number.isSafeInteger(error.code) &&
          typeof error.message === "string" && fieldsAre(data, ["jsonrpc", "id", "error"])) {
        request.reject(rpcError(error.code, error.message, error.data));
      }
    }
  };

  private handleNotification(method: string, params: RecordValue): void {
    switch (method) {
      case cancelled:
        if (isId(params.requestId) && isOptionalString(params.reason)) {
          this.inbound.get(params.requestId)?.abort(params.reason);
        }
        return;
      case "notifications/progress": {
        const id = pendingId(params.progressToken);
        if (id !== undefined && typeof params.progress === "number" &&
            Number.isFinite(params.progress) &&
            (params.total === undefined || Number.isFinite(params.total)) && isOptionalString(params.message)) {
          this.pending.get(id)?.resetOnProgress?.();
        }
        return;
      }
    }
    // Keep notifications asynchronous; host callbacks can make further requests.
    queueMicrotask(() => {
      try {
        switch (method) {
          case "ui/notifications/tool-input":
            if (isObject(params.arguments)) this.ontoolinput?.({ arguments: params.arguments });
            else if (params.arguments === undefined) this.ontoolinput?.({});
            break;
          case "ui/notifications/tool-result":
            this.ontoolresult?.(parseToolResult(params));
            break;
          case "ui/notifications/host-context-changed": {
            const context = parseHostContext(params);
            this.hostContext = { ...this.hostContext, ...context };
            this.onhostcontextchanged?.(context);
            break;
          }
        }
      } catch (error) {
        console.error("MCP App notification failed", method, error);
      }
    });
  }

  private async handleRequest(id: RequestId, method: string): Promise<void> {
    const controller = new AbortController();
    this.inbound.set(id, controller);
    let response: RecordValue;
    try {
      await Promise.resolve();
      if (controller.signal.aborted) return;
      if (method === "ping") {
        response = { id, result: {} };
      } else if (method === "ui/resource-teardown" && this.onteardown) {
        const result = await this.onteardown({}, { mcpReq: { id, signal: controller.signal } });
        if (!isObject(result)) throw rpcError(-32603, "Invalid teardown result");
        response = { id, result };
      } else {
        throw rpcError(-32601, "Method not found");
      }
    } catch (error) {
      const code = (error as { code?: number } | null)?.code;
      const data = (error as { data?: unknown } | null)?.data;
      response = { id, error: {
        code: Number.isSafeInteger(code) ? code : -32603,
        message: error instanceof Error ? error.message : "Internal error",
        ...(data === undefined ? {} : { data }),
      } };
    } finally {
      if (this.inbound.get(id) === controller) this.inbound.delete(id);
    }
    if (!controller.signal.aborted) this.send(response);
  }

  private observeSize(): void {
    const root = document.documentElement;
    let frame: number | undefined;
    let width: number | undefined;
    let height: number | undefined;
    const schedule = () => {
      if (frame !== undefined) return;
      frame = requestAnimationFrame(() => {
        frame = undefined;
        const oldHeight = root.style.height;
        root.style.height = "max-content";
        const nextHeight = Math.ceil(root.getBoundingClientRect().height);
        root.style.height = oldHeight;
        const nextWidth = Math.ceil(window.innerWidth);
        if (nextWidth === width && nextHeight === height) return;
        width = nextWidth;
        height = nextHeight;
        this.send({ method: "ui/notifications/size-changed", params: { width, height } });
      });
    };
    const observer = new ResizeObserver(schedule);
    this.stopResize = () => {
      observer.disconnect();
      if (frame !== undefined) cancelAnimationFrame(frame);
    };
    observer.observe(root);
    observer.observe(document.body);
    schedule();
  }
}

export function applyDocumentTheme(theme: Theme): void {
  const root = document.documentElement;
  root.setAttribute("data-theme", theme);
  root.style.colorScheme = theme;
}

export function applyHostStyleVariables(vars: StyleVariables, target = document.documentElement): void {
  for (const [key, value] of Object.entries(vars)) {
    if (value !== undefined) target.style.setProperty(key, value);
  }
}
