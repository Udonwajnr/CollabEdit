const Y = require("yjs");
const pool = require("../config/db");

const saveTimers = new Map();
const DEBOUNCE_MS = 2000;
const VERSION_INTERVAL_MS = 5 * 60 * 1000;
const lastVersionTime = new Map();

async function loadDocument(docId) {
  try {
    const result = await pool.query(
      "SELECT yjs_state FROM documents WHERE id = $1",
      [docId]
    );

    if (result.rows.length === 0) return null;

    const state = result.rows[0].yjs_state;
    if (!state || state.length === 0) return null;

    console.log(`✓ Loaded ${state.length} bytes for doc ${docId.slice(0, 8)}...`);
    return state;
  } catch (err) {
    console.error(`Failed to load document ${docId}:`, err);
    return null;
  }
}

function debouncedSave(docId, ydoc, userId) {
  if (saveTimers.has(docId)) {
    clearTimeout(saveTimers.get(docId));
  }

  const timer = setTimeout(async () => {
    saveTimers.delete(docId);
    await saveDocument(docId, ydoc, userId);
  }, DEBOUNCE_MS);

  saveTimers.set(docId, timer);
}

async function saveDocument(docId, ydoc, userId) {
  try {
    const update = Y.encodeStateAsUpdate(ydoc);
    const state = Buffer.from(update);

    if (state.length <= 2) {
      console.log(`Skipping save for ${docId.slice(0, 8)}... (empty doc)`);
      return;
    }

    await pool.query(
      "UPDATE documents SET yjs_state = $1, updated_at = NOW() WHERE id = $2",
      [state, docId]
    );

    console.log(`✓ Saved document ${docId.slice(0, 8)}... (${state.length} bytes)`);

    const lastVersion = lastVersionTime.get(docId) || 0;
    const now = Date.now();
    if (now - lastVersion > VERSION_INTERVAL_MS) {
      await createVersionSnapshot(docId, state, userId, "auto");
      lastVersionTime.set(docId, now);
    }
  } catch (err) {
    console.error(`SAVE FAILED for document ${docId}:`, err);
  }
}

async function createVersionSnapshot(docId, state, userId, reason = "auto") {
  try {
    await pool.query(
      "INSERT INTO document_versions (document_id, yjs_state, snapshot_reason, created_by) VALUES ($1, $2, $3, $4)",
      [docId, state, reason, userId || null]
    );
    console.log(`✓ Version snapshot created for ${docId.slice(0, 8)}...`);
  } catch (err) {
    console.error(`Failed to create version snapshot for ${docId}:`, err);
  }
}

function flushAll(docs) {
  for (const [docId, timer] of saveTimers) {
    clearTimeout(timer);
    const ydoc = docs.get(docId);
    if (ydoc) {
      saveDocument(docId, ydoc, null);
    }
  }
  saveTimers.clear();
}

module.exports = {
  loadDocument,
  debouncedSave,
  saveDocument,
  createVersionSnapshot,
  flushAll,
};