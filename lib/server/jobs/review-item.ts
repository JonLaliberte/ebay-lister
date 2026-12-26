import { APIConnectionTimeoutError } from "openai";
import { collectUsage, type AiUsage } from "@/lib/ai-usage";
import {
  getItemRow,
  finishReview,
  startReview,
  type ItemRow,
} from "@/lib/server/items";
import { fromJson } from "@/lib/server/json";
import { analysisImages } from "@/lib/server/item-photos";
import { getProviders } from "@/lib/server/providers";
import type { Job } from "@/lib/server/queue";
import { runningReviews } from "@/lib/server/review-cancellation";
import { reviewModel } from "@/lib/server/settings";
import { toItemView } from "@/lib/server/views";
import type { ListingReview } from "@/lib/types";
import { ignoreMovedOn } from "./shared";

interface Answer {
  result: ListingReview;
  source: ItemRow;
  usage: AiUsage[];
}

// Only retry persistence. The durable started marker prevents a second
// charge even after a restart, when the in-memory answer is no longer here.
const answers = new Map<string, Answer>();

async function save(job: Job, answer: Answer) {
  await ignoreMovedOn(() =>
    finishReview(
      job.subjectId,
      job.id,
      answer.result,
      answer.source,
      answer.usage,
    ),
  );
  answers.delete(job.id);
}

export async function handle(job: Job): Promise<void> {
  const cached = answers.get(job.id);
  if (cached) return save(job, cached);
  const row = await getItemRow(job.subjectId);
  if (!row) return;
  const review = fromJson<ListingReview | null>(row.listingReview, null);
  if (review?.jobId !== job.id) return;
  if (review.started) return onFinalFailure(job);
  const model = await reviewModel();
  if (!model) {
    await ignoreMovedOn(() => finishReview(row.id, job.id, null));
    return;
  }

  const controller = new AbortController();
  runningReviews.set(job.id, controller);
  try {
    const source = await startReview(row.id, job.id);
    if (!source) return;
    const { result, usage } = await collectUsage(async () => {
      try {
        const images = await analysisImages(source.id);
        controller.signal.throwIfAborted();
        return await getProviders().review(
          toItemView(source, []),
          images,
          model,
          fromJson(source.locks, {}),
          controller.signal,
        );
      } catch (error) {
        return {
          status:
            error instanceof APIConnectionTimeoutError
              ? ("timeout" as const)
              : ("failed" as const),
        };
      }
    });
    const answer: Answer = {
      source,
      result:
        "problems" in result
          ? { status: "done", problems: result.problems }
          : result,
      usage: "usage" in result ? result.usage : usage,
    };
    answers.set(job.id, answer);
    await save(job, answer);
  } finally {
    runningReviews.delete(job.id);
  }
}

export async function onFinalFailure(job: Job): Promise<void> {
  const cached = answers.get(job.id);
  if (cached) {
    try {
      await save(job, cached);
    } finally {
      answers.delete(job.id);
    }
    return;
  }
  await ignoreMovedOn(() =>
    finishReview(job.subjectId, job.id, { status: "failed" }),
  );
}
