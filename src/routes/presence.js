const express = require("express");
const { authenticate } = require("../middleware/auth");
const presenceService = require("../services/presence");

const router = express.Router();

router.use(authenticate);

// GET /api/presence/:docId - get all users currently in a document
router.get("/:docId", async (req, res) => {
  try {
    const users = await presenceService.getPresence(req.params.docId);
    res.json(users);
  } catch (err) {
    console.error("Get presence error:", err);
    res.status(500).json({ error: "Failed to get presence" });
  }
});

module.exports = router;
