"use client";

import Link from "next/link";
import { InboxPanel } from "@/app/InboxPanel";
import { ReviewBoard } from "@/app/ReviewBoard";
import { UploadPanel, UploadStatusList } from "@/app/UploadPanel";
import { useCaptureSession } from "@/lib/capture-session";
import { inboxPhotos } from "@/lib/item-filters";
import { useUploadRunner } from "@/lib/upload-runner";
import { useLister } from "../../lister-context";

export default function NewListingPage() {
  const l = useLister();
  // This tab's own upload shows in the panel, not as an unfinished upload.
  const { uploadId: activeUploadId } = useUploadRunner();
  const { uploadId: captureUploadId } = useCaptureSession();
  return (
    <div className="page">
      <p className="breadcrumb">
        <Link href="/listings">Listings</Link> / New
      </p>
      <header className="page-head">
        <h1>New listing</h1>
      </header>
      <p className="page-lede">
        Add photos of one item or many. The server sorts them into listings;
        confirm each grouping and it writes the listing.
      </p>
      <UploadPanel />
      <UploadStatusList uploads={l.uploads} activeUploadIds={[activeUploadId, captureUploadId]} onFinish={l.finishUpload} />
      {l.reviewUploads.map((u) => (
        <ReviewBoard
          key={u.id}
          upload={u}
          groups={l.items.filter((i) => i.uploadId === u.id && i.stage === "grouped")}
          orphanIds={inboxPhotos(l.allPhotos, u.id).map((p) => p.id)}
          photoById={l.photoById}
          notices={l.notices}
          onRename={l.rename}
          onLocationNote={l.editLocationNote}
          onBlurSave={l.blurSave}
          onMovePhoto={(photoId, to) => void l.movePhoto(photoId, to)}
          onReorderPhoto={(itemId, from, to) => void l.reorderPhoto(itemId, from, to)}
          onDeleteGroup={(id) => void l.deleteItem(id)}
          onAddGroup={() => void l.addItem(u.id).catch(l.report)}
          onConfirm={(id) => void l.confirm(id)}
          onConfirmAll={() => void l.confirmAll(u.id)}
        />
      ))}
      <InboxPanel
        photos={l.inbox}
        targets={l.targets}
        onMove={(photoId, itemId) => void l.movePhoto(photoId, itemId)}
        onNewItem={(photo) => void l.newItemFor(photo)}
        onRemove={l.removePhoto}
      />
      <p className="footnote">
        Work continues on the server — sorting, writing, price checks and
        posting keep going after you close this tab. Keep it open only while
        photos upload.
      </p>
    </div>
  );
}
