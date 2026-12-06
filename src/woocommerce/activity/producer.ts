import { createHash } from "node:crypto";
import type { WooCheckoutEvent, WooCheckoutJob } from "./contract.js";

interface RetainedWooCaptureJob {
  data: { contentDigest?: unknown };
  getState(): Promise<string>;
  retry(state: "failed"): Promise<void>;
}

/** Redis persistence is injected, not embedded in the HTTP route. */
export interface WooCaptureQueueClient<Job> {
  getJob(jobId: string): Promise<RetainedWooCaptureJob | undefined | null>;
  add(
    name: string,
    data: Job,
    options: {
      jobId: string;
      attempts: number;
      backoff: { type: "exponential"; delay: number };
      removeOnComplete: { age: number; count: number };
      removeOnFail: { age: number; count: number };
    },
  ): Promise<unknown>;
}
export type WooCheckoutQueueClient = WooCaptureQueueClient<WooCheckoutJob>;
export interface WooCheckoutPublisher {
  publish(
    shopId: string,
    event: WooCheckoutEvent,
  ): Promise<{ duplicate: boolean; jobId: string }>;
}
export class WooCheckoutReplayConflict extends Error {
  constructor() {
    super("event_replay_conflict");
  }
}

export function wooCaptureJobId(
  kind: "checkout" | "order",
  shopId: string,
  eventId: string,
): string {
  return `woo-${kind}-${createHash("sha256").update(shopId).update("\0").update(eventId).digest("hex")}`;
}
export function wooCheckoutJobId(shopId: string, eventId: string): string {
  return wooCaptureJobId("checkout", shopId, eventId);
}
export function wooCaptureContentDigest(event: object): string {
  return createHash("sha256").update(JSON.stringify(event)).digest("hex");
}
export function wooCheckoutContentDigest(event: WooCheckoutEvent): string {
  return wooCaptureContentDigest(event);
}

/** Same replay policy for separate Woo checkout/order queues: no permanent ledger. */
export class WooCaptureQueueProducer<Event extends { eventId: string }> {
  constructor(
    private readonly queue: WooCaptureQueueClient<
      Event & { shopId: string; contentDigest: string }
    >,
    private readonly kind: "checkout" | "order",
    private readonly jobName: string,
  ) {}

  async publish(
    shopId: string,
    event: Event,
  ): Promise<{ duplicate: boolean; jobId: string }> {
    const jobId = wooCaptureJobId(this.kind, shopId, event.eventId);
    const contentDigest = wooCaptureContentDigest(event);
    const existing = await this.queue.getJob(jobId);
    if (existing)
      return this.acceptRetained(existing, contentDigest, jobId, true);

    const payload = { ...event, shopId, contentDigest };
    await this.queue.add(this.jobName, payload, {
      jobId,
      attempts: 3,
      backoff: { type: "exponential", delay: 1000 },
      removeOnComplete: { age: 86_400, count: 10_000 },
      removeOnFail: { age: 604_800, count: 10_000 },
    });
    // BullMQ may return an already-retained job for concurrent identical IDs.
    const retained = await this.queue.getJob(jobId);
    if (!retained) throw new Error("woo_capture_enqueue_unverifiable");
    return this.acceptRetained(retained, contentDigest, jobId, false);
  }

  private async acceptRetained(
    job: RetainedWooCaptureJob,
    expected: string,
    jobId: string,
    duplicate: boolean,
  ) {
    if (job.data.contentDigest !== expected)
      throw new WooCheckoutReplayConflict();
    const state = await job.getState();
    if (state === "unknown")
      throw new Error("woo_capture_enqueue_unverifiable");
    if (state !== "failed") return { duplicate, jobId };

    try {
      // Keep the original event and attempt counters. A replay must not grant
      // the job a fresh automatic retry budget.
      await job.retry("failed");
      return { duplicate: false, jobId };
    } catch (error) {
      // Another copy of the same request may have replayed the job first.
      const current = await this.queue.getJob(jobId);
      if (!current) throw error;
      if (current.data.contentDigest !== expected)
        throw new WooCheckoutReplayConflict();
      const currentState = await current.getState();
      if (currentState === "failed" || currentState === "unknown") throw error;
      return { duplicate: true, jobId };
    }
  }
}

export class WooCheckoutQueueProducer
  extends WooCaptureQueueProducer<WooCheckoutEvent>
  implements WooCheckoutPublisher
{
  constructor(queue: WooCheckoutQueueClient) {
    super(queue, "checkout", "checkout-updated");
  }
}
