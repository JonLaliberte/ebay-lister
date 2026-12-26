"use client";

// Where "Take photos" sessions are kept on the phone until the server has
// them: one IndexedDB database with each session and its shots' bytes. Two
// tabs can each have a session, so every shot names the one it belongs to.

export interface SavedSession {
  id: string;
  startedAt: number;
  uploadId: string | null; // null: not created on the server yet
  itemId: string | null;
  finishing: boolean;
}

export interface SavedShot {
  photoId: string;
  sessionId: string;
  seq: number; // the order the shots were taken in
  name: string;
  type: string;
  size: number;
  thumb?: string;
  bytes: ArrayBuffer | null; // null: sent or pending removal
  removing?: boolean;
}

export interface CaptureStore {
  sessions(): Promise<SavedSession[]>;
  shots(sessionId: string): Promise<SavedShot[]>;
  saveSession(session: SavedSession): Promise<void>;
  deleteSession(id: string): Promise<void>;
  // The shot and its session together, so a saved shot always has its destination.
  saveShot(shot: SavedShot, session: SavedSession): Promise<void>;
  deleteShots(photoIds: string[]): Promise<void>;
}

const DB_NAME = "lister-capture";

export function indexedDbCaptureStore(): CaptureStore {
  let opened: Promise<IDBDatabase> | null = null;
  const open = () =>
    (opened ??= new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => {
        req.result.createObjectStore("sessions", { keyPath: "id" });
        req.result
          .createObjectStore("shots", { keyPath: "photoId" })
          .createIndex("sessionId", "sessionId");
      };
      req.onsuccess = () => {
        // iOS can drop the connection of a page in the background; reopen then.
        req.result.onclose = () => (opened = null);
        resolve(req.result);
      };
      req.onerror = () => reject(req.error);
    }).catch((e) => {
      opened = null;
      throw e;
    }));

  // Resolves once the transaction is committed, not merely requested.
  const run = async <T>(
    mode: IDBTransactionMode,
    body: (tx: IDBTransaction) => () => T,
  ): Promise<T> => {
    const db = await open();
    return new Promise<T>((resolve, reject) => {
      const tx = db.transaction(["sessions", "shots"], mode);
      const result = body(tx);
      tx.oncomplete = () => resolve(result());
      tx.onabort = tx.onerror = () => reject(tx.error);
    });
  };

  return {
    sessions: () =>
      run("readonly", (tx) => {
        const req = tx.objectStore("sessions").getAll();
        return () => req.result as SavedSession[];
      }),
    shots: (sessionId) =>
      run("readonly", (tx) => {
        const req = tx.objectStore("shots").index("sessionId").getAll(sessionId);
        return () => req.result as SavedShot[];
      }),
    saveSession: (session) =>
      run("readwrite", (tx) => {
        tx.objectStore("sessions").put(session);
        return () => undefined;
      }),
    deleteSession: (id) =>
      run("readwrite", (tx) => {
        tx.objectStore("sessions").delete(id);
        return () => undefined;
      }),
    saveShot: (shot, session) =>
      run("readwrite", (tx) => {
        tx.objectStore("sessions").put(session);
        tx.objectStore("shots").put(shot);
        return () => undefined;
      }),
    deleteShots: (photoIds) =>
      run("readwrite", (tx) => {
        for (const id of photoIds) tx.objectStore("shots").delete(id);
        return () => undefined;
      }),
  };
}
