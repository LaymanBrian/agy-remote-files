import type { App } from "@modelcontextprotocol/ext-apps";
import type { RemoteTools } from "./types";

type Priority = "interactive" | "transfer" | "prefetch";
type Call = ReturnType<App["callServerTool"]> extends Promise<infer Result> ? Result : never;

interface Job {
  start: () => void;
}

export class RpcScheduler {
  readonly maxTotal = 3;
  readonly maxTransfer = 2;
  private active = 0;
  private activeTransfers = 0;
  private readonly queues: Record<Priority, Job[]> = { interactive: [], transfer: [], prefetch: [] };

  run<T>(priority: Priority, task: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(signal.reason);
        return;
      }
      const queue = this.queues[priority];
      const abort = () => {
        const index = queue.indexOf(job);
        if (index !== -1) queue.splice(index, 1);
        reject(signal?.reason);
        this.drain();
      };
      const job: Job = {
        start: () => {
          signal?.removeEventListener("abort", abort);
          this.active++;
          if (priority !== "interactive") this.activeTransfers++;
          // Let an in-flight request settle before its caller frees the transfer session.
          void Promise.resolve().then(task).then(resolve, reject).finally(() => {
            this.active--;
            if (priority !== "interactive") this.activeTransfers--;
            this.drain();
          });
        },
      };
      signal?.addEventListener("abort", abort, { once: true });
      queue.push(job);
      this.drain();
    });
  }

  private drain(): void {
    while (this.active < this.maxTotal) {
      const job = this.queues.interactive.shift()
        ?? (this.activeTransfers < this.maxTransfer
          ? this.queues.transfer.shift() ?? this.queues.prefetch.shift() : undefined);
      if (!job) return;
      job.start();
    }
  }
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string" && error !== "") return error;
  return "操作失败，请重试。";
}

export function resultError(result: {
  structuredContent?: unknown;
  content?: readonly { type: string; text?: string }[];
}): string {
  const data = result.structuredContent;
  const error = typeof data === "object" && data && "error" in data ? data.error : undefined;
  if (typeof error === "string" && error.trim()) return error;
  if (typeof error === "object" && error && "message" in error && typeof error.message === "string") {
    return error.message;
  }
  return result.content?.find(item => item.type === "text")?.text || "远程工具调用失败。";
}

export class RemoteApi {
  readonly scheduler = new RpcScheduler();

  constructor(private readonly app: Pick<App, "callServerTool">) {}

  update<K extends "rf_update_check" | "rf_update_apply">(name: K, args: RemoteTools[K][0]): Promise<RemoteTools[K][1]> {
    const timeout = name === "rf_update_check" ? 60_000 : 180_000;
    return this.call(name, args, "interactive", undefined, undefined, timeout);
  }

  async call<K extends keyof RemoteTools>(
    name: K,
    args: RemoteTools[K][0],
    priority: Priority = "interactive",
    signal?: AbortSignal,
    onPrefetchDispatch?: () => void,
    timeout?: number,
  ): Promise<RemoteTools[K][1]> {
    const result: Call = await this.scheduler.run(priority, () => {
      if (priority === "prefetch" || name === "rf_download_begin" || name === "rf_download_archive_begin") {
        // Cancel queued work, but keep the response to any dispatched begin so its handle can be closed.
        signal?.throwIfAborted();
        onPrefetchDispatch?.();
        return this.app.callServerTool({ name, arguments: { ...args } });
      }
      return this.app.callServerTool({ name, arguments: { ...args } }, { signal, timeout });
    }, signal);
    if (result.isError) throw new Error(resultError(result));
    if (!result.structuredContent) throw new Error("远程工具未返回结构化结果。");
    return result.structuredContent as unknown as RemoteTools[K][1];
  }
}
