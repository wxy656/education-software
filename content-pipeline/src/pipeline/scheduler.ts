import type { StageId } from "./artifacts.js";

const defaults = { llm_total: 4, llm_text: 4, llm_vision: 2, local_cpu: 4, local_align: 2, remote_tts: 2, remote_asr: 2 };
export type ResourcePoolId = keyof typeof defaults;
export type ScheduleStrategy = "balanced" | "module_first" | "work_first";
const poolIds = Object.keys(defaults) as ResourcePoolId[];

export function isQuotaError(err: unknown) {
  const error = err as { status?: number; statusCode?: number; code?: string; message?: string };
  return error?.status === 429 || error?.statusCode === 429 ||
    /\b429\b|quota|rate[_ -]?limit|配额耗尽|额度不足/i.test(`${error?.code} ${error?.message ?? err}`);
}

function requiredPools(id: ResourcePoolId): ResourcePoolId[] {
  return id === "llm_text" || id === "llm_vision" ? [id, "llm_total"] : [id];
}

interface Request {
  pools: ResourcePoolId[];
  priority: (now: number) => number;
  start: () => void;
}

export class ResourcePoolManager {
  private readonly limits: typeof defaults;
  private readonly active = new Map<ResourcePoolId, number>(poolIds.map(id => [id, 0]));
  private readonly circuits = new Map<ResourcePoolId, { reason: string; retryAt: number; timer: NodeJS.Timeout }>();
  private readonly waiting: Request[] = [];
  private scheduled = false;

  constructor(limits: Partial<typeof defaults> = {}) {
    this.limits = { ...defaults, ...limits };
  }

  updateLimits(partial: Partial<typeof defaults>) {
    Object.assign(this.limits, partial);
    this.wake();
  }

  tripCircuit(id: ResourcePoolId, reason: string, cooldownMs: number) {
    clearTimeout(this.circuits.get(id)?.timer);
    const timer = setTimeout(() => this.clearCircuit(id), cooldownMs);
    if (!this.waiting.some(request => request.pools.includes(id))) timer.unref();
    this.circuits.set(id, { reason, retryAt: Date.now() + cooldownMs, timer });
  }

  clearCircuit(id: ResourcePoolId) {
    clearTimeout(this.circuits.get(id)?.timer);
    this.circuits.delete(id);
    this.wake();
  }

  isTripped(id: ResourcePoolId) {
    return requiredPools(id).some(pool => this.circuits.has(pool));
  }

  getSnapshot() {
    const snapshot = (id: ResourcePoolId) => {
      const circuit = requiredPools(id).map(pool => this.circuits.get(pool)).find(Boolean);
      return {
        limit: this.limits[id], active: this.active.get(id)!,
        queued: this.waiting.filter(request => request.pools.includes(id)).length,
        circuitOpen: !!circuit, circuitReason: circuit?.reason, retryAt: circuit?.retryAt,
      };
    };
    return Object.fromEntries(poolIds.map(id => [id, snapshot(id)])) as Record<ResourcePoolId, ReturnType<typeof snapshot>>;
  }

  private wake() {
    if (this.scheduled) return;
    this.scheduled = true;
    queueMicrotask(() => {
      this.scheduled = false;
      while (this.waiting.length) {
        const now = Date.now();
        let best = -Infinity;
        let index = -1;
        for (const [i, request] of this.waiting.entries()) {
          if (request.pools.some(id => this.circuits.has(id) || this.active.get(id)! >= this.limits[id])) continue;
          const score = request.priority(now);
          if (score > best) {
            best = score;
            index = i;
          }
        }
        if (index === -1) break;
        const [request] = this.waiting.splice(index, 1);
        for (const id of request.pools) this.active.set(id, this.active.get(id)! + 1);
        request.start();
      }
      for (const [id, { timer }] of this.circuits) {
        if (this.waiting.some(request => request.pools.includes(id))) timer.ref();
        else timer.unref();
      }
    });
  }

  run<T>(id: ResourcePoolId, fn: () => Promise<T>, priority: Request["priority"] = () => 0): Promise<T> {
    const pools = requiredPools(id);
    return new Promise<T>((resolve, reject) => {
      this.waiting.push({ pools, priority, start: async () => {
        try {
          resolve(await fn());
        } catch (error) {
          if (isQuotaError(error)) this.tripCircuit(id, String(error), 60_000);
          reject(error);
        } finally {
          for (const pool of pools) this.active.set(pool, this.active.get(pool)! - 1);
          this.wake();
        }
      } });
      this.wake();
    });
  }
}

export interface PipelineTask {
  nodeKey: string;
  seriesKey: string;
  stage: StageId;
  nodeType: string;
  workId?: string;
  executor: ResourcePoolId;
  topoDepth: number;
  workRemainingCount: number;
  enqueuedAt: number;
  run: () => Promise<void>;
}

export class PipelineScheduler {
  private lastTask?: PipelineTask;
  private readonly running = new Set<string>();
  private readonly counts = new Map<string, number>();
  private readonly pending = new Set<Promise<void>>();
  private readonly errors: unknown[] = [];

  constructor(private readonly pools = new ResourcePoolManager(), private strategy: ScheduleStrategy = "balanced") {}

  setStrategy(strategy: ScheduleStrategy) {
    this.strategy = strategy;
  }

  getStrategy() {
    return this.strategy;
  }

  private priority(task: PipelineTask, now: number) {
    if (this.running.has(task.nodeKey)) return -Infinity;
    const last = this.lastTask;
    if (this.strategy === "module_first") {
      const sameModule = last?.stage === task.stage && last.nodeType === task.nodeType;
      return -task.topoDepth + (sameModule ? 0.5 : 0);
    }
    if (this.strategy === "work_first") {
      const sameWork = task.workId && last?.seriesKey === task.seriesKey && last.workId === task.workId;
      return -task.workRemainingCount + (sameWork ? 0.5 : 0);
    }
    const count = this.counts.get(task.nodeType) ?? 0;
    return (now - task.enqueuedAt) / 1000 + task.topoDepth + 10 / (1 + count);
  }

  submit(task: PipelineTask) {
    const promise = this.pools.run(task.executor, async () => {
      this.lastTask = task;
      this.running.add(task.nodeKey);
      this.counts.set(task.nodeType, (this.counts.get(task.nodeType) ?? 0) + 1);
      try {
        await task.run();
      } finally {
        this.running.delete(task.nodeKey);
      }
    }, now => this.priority(task, now));
    this.pending.add(promise);
    promise.then(() => this.pending.delete(promise), error => {
      this.pending.delete(promise);
      this.errors.push(error);
    });
    return promise;
  }

  submitBatch(tasks: readonly PipelineTask[]) {
    for (const task of tasks) this.submit(task);
  }

  async drain() {
    while (this.pending.size) await Promise.allSettled(this.pending);
    this.lastTask = undefined;
    this.counts.clear();
    if (this.errors.length) throw new AggregateError(this.errors.splice(0), "Pipeline tasks failed");
  }

  getStatus() {
    return { strategy: this.strategy, running: this.running.size, queued: this.pending.size - this.running.size,
      pools: this.pools.getSnapshot() };
  }
}
