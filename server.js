require("dotenv").config();


console.log(process.env.DATABASE_URL);
const express = require("express");
const cors = require("cors");
const http = require("http");

const authRoutes = require("./src/routes/auth");
const documentRoutes = require("./src/routes/documents");
const presenceRoutes = require("./src/routes/presence");
const { setupWebSocket } = require("./src/services/websocket");
const persistence = require("./src/services/persistence");
const redis = require("./src/config/redis");

const app = express();
const server = http.createServer(app);

// --- Middleware ---
app.use(cors({
  origin: process.env.CLIENT_URL || "http://localhost:5173",
  credentials: true,
}));
app.use(express.json());

// --- Health check ---
app.get("/api/health", (req, res) => {
  res.json({ status: "ok", timestamp: new Date().toISOString() });
});

// --- REST Routes ---
app.use("/api/auth", authRoutes);
app.use("/api/documents", documentRoutes);
app.use("/api/presence", presenceRoutes);

// --- WebSocket Server (handles /ws/:docId) ---
const { wss, docs } = setupWebSocket(server);

// --- Connect Redis ---
redis.connect().catch((err) => {
  console.warn("Redis not available, presence features disabled:", err.message);
});

// --- Graceful shutdown ---
function shutdown() {
  console.log("\nShutting down gracefully...");

  // Save all pending documents
  persistence.flushAll(docs);

  // Close WebSocket server
  wss.close(() => {
    console.log("WebSocket server closed");
  });

  // Close Redis
  redis.quit().catch(() => {});

  // Close HTTP server
  server.close(() => {
    console.log("HTTP server closed");
    process.exit(0);
  });

  // Force exit after 5 seconds
  setTimeout(() => {
    console.log("Forcing shutdown...");
    process.exit(1);
  }, 5000);
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

// --- Start ---
const PORT = process.env.PORT || 3001;
server.listen(PORT, () => {
  console.log(`
╔══════════════════════════════════════════╗
║   Collab Editor Backend                  ║
║──────────────────────────────────────────║
║   HTTP  → http://localhost:${PORT}          ║
║   WS    → ws://localhost:${PORT}/ws/:docId  ║
╚══════════════════════════════════════════╝
  `);
});
