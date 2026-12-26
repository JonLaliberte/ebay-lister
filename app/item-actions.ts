import type { ItemChanges } from "@/lib/server/items";
import type { ListingResult } from "@/lib/types";

// Actions a listing can trigger; the provider sends each one to the server.
export interface ItemActions {
  onEdit: (id: string, patch: Partial<ListingResult>) => void;
  // `auto`: a save the app makes on its own (policy defaults); it keeps notices.
  onGroupEdit: (
    id: string,
    changes: ItemChanges,
    opts?: { auto?: boolean },
  ) => void;
  onRename: (id: string, name: string) => void;
  // Save this item's pending edits now (called when a text field loses focus).
  onBlurSave: (id: string) => void;
  onRetry: (id: string) => void;
  onPost: (id: string) => void;
  onConfirm: (id: string) => void;
  onPrepare: (id: string) => Promise<void>;
  onReview: (id: string) => Promise<void>;
  onRecheckPrices: (id: string) => Promise<void>;
  // One SoldComps search (monthly quota); a failure shows as the item's notice.
  onCheckSoldPrices: (id: string) => Promise<void>;
  // Rewrites the title and description with the comps as references and
  // saves them.
  onRewriteWithComps: (id: string) => Promise<RewriteApplied>;
  onToggleAnalysis: (photoId: string, selected: boolean) => void;
}

export interface RewriteApplied {
  references: number;
  // The text replaced (what Undo restores) and the text saved in its place.
  before: { title: string; description: string };
  after: { title: string; description: string };
}
