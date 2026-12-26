import { registerHandler } from "@/lib/server/worker";
import * as sortUpload from "./sort-upload";
import * as writeItem from "./write-item";
import * as prepareItem from "./prepare-item";
import * as compsItem from "./comps-item";
import * as reviewItem from "./review-item";
import * as postItem from "./post-item";

// One place that wires every job kind to its handler; the worker and the
// pipeline tests call this once at startup.
export function registerAllHandlers(): void {
  registerHandler("sort_upload", sortUpload.handle, sortUpload.onFinalFailure);
  registerHandler("write_item", writeItem.handle, writeItem.onFinalFailure);
  registerHandler("prepare_item", prepareItem.handle, prepareItem.onFinalFailure);
  registerHandler("comps_item", compsItem.handle);
  registerHandler("review_item", reviewItem.handle, reviewItem.onFinalFailure);
  registerHandler("post_item", postItem.handle, postItem.onFinalFailure);
}
