const express = require("express");
const pool = require("../config/db");
const { authenticate } = require("../middleware/auth");

const router = express.Router();

// All document routes require auth
router.use(authenticate);

// POST /api/documents - create a new document
router.post("/", async (req, res) => {
  try {
    const { title } = req.body;
    const result = await pool.query(
      `INSERT INTO documents (title, owner_id)
       VALUES ($1, $2)
       RETURNING id, title, owner_id, created_at, updated_at`,
      [title || "Untitled Document", req.user.id]
    );

    res.status(201).json(result.rows[0]);
  } catch (err) {
    console.error("Create document error:", err);
    res.status(500).json({ error: "Failed to create document" });
  }
});

// GET /api/documents - list all documents user owns or has access to
router.get("/", async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT DISTINCT d.id, d.title, d.owner_id, d.created_at, d.updated_at,
              u.username AS owner_name, u.avatar_color AS owner_color,
              CASE
                WHEN d.owner_id = $1 THEN 'owner'
                ELSE dp.role
              END AS user_role
       FROM documents d
       JOIN users u ON d.owner_id = u.id
       LEFT JOIN document_permissions dp ON dp.document_id = d.id AND dp.user_id = $1
       WHERE d.owner_id = $1 OR dp.user_id = $1
       ORDER BY d.updated_at DESC`,
      [req.user.id]
    );

    res.json(result.rows);
  } catch (err) {
    console.error("List documents error:", err);
    res.status(500).json({ error: "Failed to list documents" });
  }
});

// GET /api/documents/:id - get a single document (checks permission)
router.get("/:id", async (req, res) => {
  try {
    const { id } = req.params;

    const result = await pool.query(
      `SELECT d.id, d.title, d.owner_id, d.created_at, d.updated_at,
              u.username AS owner_name
       FROM documents d
       JOIN users u ON d.owner_id = u.id
       WHERE d.id = $1`,
      [id]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ error: "Document not found" });
    }

    const doc = result.rows[0];

    // Check access
    const hasAccess = await checkDocumentAccess(id, req.user.id);
    if (!hasAccess) {
      return res.status(403).json({ error: "No access to this document" });
    }

    // Get user's role
    const role = doc.owner_id === req.user.id
      ? "owner"
      : (await getDocumentRole(id, req.user.id));

    res.json({ ...doc, userRole: role });
  } catch (err) {
    console.error("Get document error:", err);
    res.status(500).json({ error: "Failed to get document" });
  }
});

// PATCH /api/documents/:id - update document title
router.patch("/:id", async (req, res) => {
  try {
    const { id } = req.params;
    const { title } = req.body;

    // Only owner or editor can rename
    const role = await getFullRole(id, req.user.id);
    if (!role || role === "viewer") {
      return res.status(403).json({ error: "No permission to edit this document" });
    }

    const result = await pool.query(
      `UPDATE documents SET title = $1, updated_at = NOW()
       WHERE id = $2
       RETURNING id, title, updated_at`,
      [title, id]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ error: "Document not found" });
    }

    res.json(result.rows[0]);
  } catch (err) {
    console.error("Update document error:", err);
    res.status(500).json({ error: "Failed to update document" });
  }
});

// DELETE /api/documents/:id - delete document (owner only)
router.delete("/:id", async (req, res) => {
  try {
    const { id } = req.params;

    const result = await pool.query(
      "DELETE FROM documents WHERE id = $1 AND owner_id = $2 RETURNING id",
      [id, req.user.id]
    );

    if (result.rows.length === 0) {
      return res.status(403).json({ error: "Only the owner can delete this document" });
    }

    res.json({ message: "Document deleted" });
  } catch (err) {
    console.error("Delete document error:", err);
    res.status(500).json({ error: "Failed to delete document" });
  }
});

// POST /api/documents/:id/share - share document with another user
router.post("/:id/share", async (req, res) => {
  try {
    const { id } = req.params;
    const { email, role } = req.body;

    if (!email || !["viewer", "editor"].includes(role)) {
      return res.status(400).json({ error: "Valid email and role (viewer/editor) required" });
    }

    // Only owner can share
    const doc = await pool.query("SELECT owner_id FROM documents WHERE id = $1", [id]);
    if (doc.rows.length === 0) {
      return res.status(404).json({ error: "Document not found" });
    }
    if (doc.rows[0].owner_id !== req.user.id) {
      return res.status(403).json({ error: "Only the owner can share this document" });
    }

    // Find user by email
    const userResult = await pool.query("SELECT id, username, email FROM users WHERE email = $1", [email]);
    if (userResult.rows.length === 0) {
      return res.status(404).json({ error: "User not found with that email" });
    }

    const targetUser = userResult.rows[0];
    if (targetUser.id === req.user.id) {
      return res.status(400).json({ error: "Cannot share with yourself" });
    }

    // Upsert permission
    await pool.query(
      `INSERT INTO document_permissions (document_id, user_id, role)
       VALUES ($1, $2, $3)
       ON CONFLICT (document_id, user_id)
       DO UPDATE SET role = $3`,
      [id, targetUser.id, role]
    );

    res.json({
      message: `Document shared with ${targetUser.username} as ${role}`,
      sharedWith: { id: targetUser.id, username: targetUser.username, email: targetUser.email, role },
    });
  } catch (err) {
    console.error("Share document error:", err);
    res.status(500).json({ error: "Failed to share document" });
  }
});

// GET /api/documents/:id/collaborators - list all collaborators
router.get("/:id/collaborators", async (req, res) => {
  try {
    const { id } = req.params;

    const hasAccess = await checkDocumentAccess(id, req.user.id);
    if (!hasAccess) {
      return res.status(403).json({ error: "No access to this document" });
    }

    // Get owner + all shared users
    const result = await pool.query(
      `SELECT u.id, u.username, u.email, u.avatar_color, 'owner' AS role
       FROM documents d JOIN users u ON d.owner_id = u.id
       WHERE d.id = $1
       UNION ALL
       SELECT u.id, u.username, u.email, u.avatar_color, dp.role
       FROM document_permissions dp JOIN users u ON dp.user_id = u.id
       WHERE dp.document_id = $1`,
      [id]
    );

    res.json(result.rows);
  } catch (err) {
    console.error("Get collaborators error:", err);
    res.status(500).json({ error: "Failed to get collaborators" });
  }
});

// DELETE /api/documents/:id/share/:userId - revoke access
router.delete("/:id/share/:userId", async (req, res) => {
  try {
    const { id, userId } = req.params;

    // Only owner can revoke
    const doc = await pool.query("SELECT owner_id FROM documents WHERE id = $1", [id]);
    if (doc.rows.length === 0 || doc.rows[0].owner_id !== req.user.id) {
      return res.status(403).json({ error: "Only the owner can revoke access" });
    }

    await pool.query(
      "DELETE FROM document_permissions WHERE document_id = $1 AND user_id = $2",
      [id, userId]
    );

    res.json({ message: "Access revoked" });
  } catch (err) {
    console.error("Revoke access error:", err);
    res.status(500).json({ error: "Failed to revoke access" });
  }
});

// GET /api/documents/:id/versions - get version history
router.get("/:id/versions", async (req, res) => {
  try {
    const { id } = req.params;

    const hasAccess = await checkDocumentAccess(id, req.user.id);
    if (!hasAccess) {
      return res.status(403).json({ error: "No access to this document" });
    }

    const result = await pool.query(
      `SELECT dv.id, dv.snapshot_reason, dv.created_at, u.username AS created_by_name
       FROM document_versions dv
       LEFT JOIN users u ON dv.created_by = u.id
       WHERE dv.document_id = $1
       ORDER BY dv.created_at DESC
       LIMIT 50`,
      [id]
    );

    res.json(result.rows);
  } catch (err) {
    console.error("Get versions error:", err);
    res.status(500).json({ error: "Failed to get versions" });
  }
});

// --- Helper functions ---

async function checkDocumentAccess(documentId, userId) {
  const result = await pool.query(
    `SELECT 1 FROM documents WHERE id = $1 AND owner_id = $2
     UNION
     SELECT 1 FROM document_permissions WHERE document_id = $1 AND user_id = $2`,
    [documentId, userId]
  );
  return result.rows.length > 0;
}

async function getDocumentRole(documentId, userId) {
  const result = await pool.query(
    "SELECT role FROM document_permissions WHERE document_id = $1 AND user_id = $2",
    [documentId, userId]
  );
  return result.rows.length > 0 ? result.rows[0].role : null;
}

async function getFullRole(documentId, userId) {
  const doc = await pool.query("SELECT owner_id FROM documents WHERE id = $1", [documentId]);
  if (doc.rows.length === 0) return null;
  if (doc.rows[0].owner_id === userId) return "owner";
  return getDocumentRole(documentId, userId);
}

module.exports = router;
