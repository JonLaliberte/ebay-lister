"use client";

import { useEffect, useRef, useState } from "react";
import { apiPut } from "@/lib/api-client";
import type { ModelOption } from "@/app/api/models/route";

interface ModelsPayload {
  sortModels: ModelOption[];
  reviewModels: ModelOption[];
  analysisModels: ModelOption[];
}

// Saved on the server so the background worker uses the same choice.
interface SavedModels {
  sortModel?: string;
  reviewModel?: string;
  analysisModel?: string;
}

function choose(options: ModelOption[], saved?: string): string {
  if (saved && options.some((m) => m.id === saved)) return saved;
  return options.find((m) => m.isDefault)?.id ?? options[0]?.id ?? "";
}

export function ModelSelector() {
  const [open, setOpen] = useState(false);
  const [models, setModels] = useState<ModelsPayload | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [saveError, setSaveError] = useState("");
  const [sortModel, setSortModel] = useState("");
  const [reviewModel, setReviewModel] = useState("");
  const [analysisModel, setAnalysisModel] = useState("");
  // What the server holds, to fall back to when a save fails.
  const saved = useRef<SavedModels>({});

  useEffect(() => {
    let active = true;
    Promise.all([
      fetch("/api/models").then((r) => r.json() as Promise<ModelsPayload>),
      fetch("/api/settings/models", { cache: "no-store" }).then(
        async (r): Promise<SavedModels> =>
          r.ok ? ((await r.json()) as SavedModels) : {},
      ),
    ])
      .then(([data, stored]) => {
        if (!active) return;
        saved.current = stored;
        setModels(data);
        setSortModel(choose(data.sortModels, stored.sortModel));
        setReviewModel(choose(data.reviewModels, stored.reviewModel));
        setAnalysisModel(choose(data.analysisModels, stored.analysisModel));
      })
      .catch(() => {
        if (active) setLoadError(true);
      });
    return () => {
      active = false;
    };
  }, []);

  const save = async (changes: SavedModels) => {
    setSaveError("");
    try {
      const res = await apiPut("/api/settings/models", changes);
      if (!res.ok) throw new Error(`Save failed (${res.status}).`);
      saved.current = (await res.json()) as SavedModels;
    } catch {
      setSaveError(
        "Couldn’t save that choice. The server keeps using its previous model.",
      );
      // Show the choice the server still has.
      if (!models) return;
      if (changes.sortModel !== undefined)
        setSortModel(choose(models.sortModels, saved.current.sortModel));
      if (changes.reviewModel !== undefined)
        setReviewModel(choose(models.reviewModels, saved.current.reviewModel));
      if (changes.analysisModel !== undefined)
        setAnalysisModel(
          choose(models.analysisModels, saved.current.analysisModel),
        );
    }
  };

  const handleSortChange = (id: string) => {
    setSortModel(id);
    void save({ sortModel: id });
  };

  const handleAnalysisChange = (id: string) => {
    setAnalysisModel(id);
    void save({ analysisModel: id });
  };

  const sortDesc = models?.sortModels.find((m) => m.id === sortModel)?.description;
  const analysisDesc = models?.analysisModels.find(
    (m) => m.id === analysisModel,
  )?.description;

  return (
    <>
      <button
        type="button"
        className="btn btn-ghost model-settings-btn"
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        aria-controls="model-settings-body"
      >
        ⚙ Model Settings <span aria-hidden="true">{open ? "▲" : "▼"}</span>
      </button>

      {open && (
        <div id="model-settings-body" className="model-settings-body">
          {loadError && (
            <p className="note note-error" style={{ margin: 0, gridColumn: "1 / -1" }}>
              Couldn&rsquo;t load the model list — the server uses its defaults.
            </p>
          )}
          {saveError && (
            <p className="note note-error" style={{ margin: 0, gridColumn: "1 / -1" }}>
              {saveError}
            </p>
          )}

          <div className="field">
            <label htmlFor="sort-model">Photo Sorting Model</label>
            {models ? (
              <select
                id="sort-model"
                value={sortModel}
                onChange={(e) => handleSortChange(e.target.value)}
                className="model-select"
              >
                {models.sortModels.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.displayName}
                    {m.isDefault ? " (default)" : ""}
                  </option>
                ))}
              </select>
            ) : (
              <select disabled className="model-select">
                <option>Loading…</option>
              </select>
            )}
            {sortDesc && <span className="field-hint model-hint">{sortDesc}</span>}
          </div>

          <div className="field">
            <label htmlFor="analysis-model">Listing Generation Model</label>
            {models ? (
              <select
                id="analysis-model"
                value={analysisModel}
                onChange={(e) => handleAnalysisChange(e.target.value)}
                className="model-select"
              >
                {models.analysisModels.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.displayName}
                    {m.isDefault ? " (default)" : ""}
                  </option>
                ))}
              </select>
            ) : (
              <select disabled className="model-select">
                <option>Loading…</option>
              </select>
            )}
            {analysisDesc && (
              <span className="field-hint model-hint">{analysisDesc}</span>
            )}
          </div>
          <div className="field">
            <label htmlFor="review-model">Listing Review Model</label>
            <select id="review-model" className="model-select" disabled={!models}
              value={reviewModel} onChange={(e) => {
                setReviewModel(e.target.value);
                void save({ reviewModel: e.target.value });
              }}>
              {models?.reviewModels.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.displayName}{m.isDefault ? " (default)" : ""}
                </option>
              ))}
            </select>
            <span className="field-hint model-hint">
              {reviewModel === "off" ? "Skip listing reviews." : "Checks each new listing after pricing. Edits only get another review on request."}
            </span>
          </div>
        </div>
      )}
    </>
  );
}
