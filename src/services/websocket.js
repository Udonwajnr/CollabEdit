const { WebSocketServer } = require("ws");
const Y = require("yjs");
const syncProtocol = require("y-protocols/sync");
const awarenessProtocol = require("y-protocols/awareness");
const encoding = require("lib0/encoding");
const decoding = require("lib0/decoding");
const pool = require("../config/db");
const { authenticateWs } = require("../middleware/auth");
const persistence = require("./persistence");
const presenceService = require("./presence");

const MSG_SYNC = 0;
const MSG_AWARENESS = 1;

const docRooms = new Map();

async function getOrCreateRoom(docId) {
  if (docRooms.has(docId)) {
    return docRooms.get(docId);
  }

  const ydoc = new Y.Doc();
  const awareness = new awarenessProtocol.Awareness(ydoc);
  awareness.setLocalState(null);

  const room = { ydoc, awareness, connections: new Set() };
  docRooms.set(docId, room);

  const savedState = await persistence.loadDocument(docId);
  if (savedState) {
    Y.applyUpdate(ydoc, new Uint8Array(savedState));
    console.log(`Loaded saved state for doc ${docId.slice(0, 8)}...`);
  }

  ydoc.on("update", (update, origin) => {
    persistence.debouncedSave(docId, ydoc, null);

    const encoder = encoding.createEncoder();
    encoding.writeVarUint(encoder, MSG_SYNC);
    syncProtocol.writeUpdate(encoder, update);
    const message = encoding.toUint8Array(encoder);

    for (const conn of room.connections) {
      if (conn !== origin) {
        send(conn.ws, message);
      }
    }
  });

  awareness.on("update", ({ added, updated, removed }) => {
    const changedClients = added.concat(updated, removed);
    const encoder = encoding.createEncoder();
    encoding.writeVarUint(encoder, MSG_AWARENESS);
    encoding.writeVarUint8Array(
      encoder,
      awarenessProtocol.encodeAwarenessUpdate(awareness, changedClients)
    );
    const message = encoding.toUint8Array(encoder);

    for (const conn of room.connections) {
      send(conn.ws, message);
    }
  });

  return room;
}

async function cleanupRoom(docId) {
  const room = docRooms.get(docId);
  if (!room) return;

  await persistence.saveDocument(docId, room.ydoc, null);
  room.awareness.destroy();
  room.ydoc.destroy();
  docRooms.delete(docId);
  console.log(`Doc ${docId.slice(0, 8)}... cleaned up`);
}

async function checkAccess(docId, userId) {
  const result = await pool.query(
    `SELECT 1 FROM documents WHERE id = $1 AND owner_id = $2
     UNION
     SELECT 1 FROM document_permissions WHERE document_id = $1 AND user_id = $2`,
    [docId, userId]
  );
  return result.rows.length > 0;
}

function send(ws, message) {
  if (ws.readyState === ws.OPEN) {
    ws.send(message, (err) => {
      if (err) console.error("WS send error:", err);
    });
  }
}

function processMessage(data, ws, room, conn) {
  try {
    const message = new Uint8Array(data);
    const decoder = decoding.createDecoder(message);
    const messageType = decoding.readVarUint(decoder);

    switch (messageType) {
      case MSG_SYNC: {
        const encoder = encoding.createEncoder();
        encoding.writeVarUint(encoder, MSG_SYNC);
        syncProtocol.readSyncMessage(decoder, encoder, room.ydoc, conn);

        if (encoding.length(encoder) > 1) {
          send(ws, encoding.toUint8Array(encoder));
        }
        break;
      }

      case MSG_AWARENESS: {
        awarenessProtocol.applyAwarenessUpdate(
          room.awareness,
          decoding.readVarUint8Array(decoder),
          conn
        );
        break;
      }
    }
  } catch (err) {
    console.error("Handle message error:", err);
  }
}

function setupWebSocket(server) {
  const wss = new WebSocketServer({ noServer: true });

  server.on("upgrade", async (request, socket, head) => {
    try {
      const url = new URL(request.url, `http://${request.headers.host}`);
      const docId = url.pathname.replace("/ws/", "").replace("/", "");
      const token = url.searchParams.get("token");

      if (!docId || !token) {
        socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
        socket.destroy();
        return;
      }

      const user = authenticateWs(token);
      if (!user) {
        socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
        socket.destroy();
        return;
      }

      const hasAccess = await checkAccess(docId, user.id);
      if (!hasAccess) {
        socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
        socket.destroy();
        return;
      }

      wss.handleUpgrade(request, socket, head, (ws) => {
        wss.emit("connection", ws, request, { docId, user });
      });
    } catch (err) {
      console.error("Upgrade error:", err);
      socket.write("HTTP/1.1 500 Internal Server Error\r\n\r\n");
      socket.destroy();
    }
  });

  wss.on("connection", async (ws, request, { docId, user }) => {
    console.log(`User ${user.username} connected to doc ${docId.slice(0, 8)}...`);

    // CRITICAL FIX: Buffer messages that arrive while room is loading
    const messageQueue = [];
    let roomReady = false;

    ws.on("message", (data) => {
      if (!roomReady) {
        messageQueue.push(data);
        return;
      }
      processMessage(data, ws, ws._room, ws._conn);
    });

    // Now load the room (this may take time if Neon is cold starting)
    const room = await getOrCreateRoom(docId);
    const conn = { ws, user };
    room.connections.add(conn);

    // Attach room/conn to ws for the message handler
    ws._room = room;
    ws._conn = conn;
    roomReady = true;

    await presenceService.setPresence(docId, user.id, {
      username: user.username,
      avatarColor: "#6366f1",
    });

    // Send sync step 1 to client
    const syncEncoder = encoding.createEncoder();
    encoding.writeVarUint(syncEncoder, MSG_SYNC);
    syncProtocol.writeSyncStep1(syncEncoder, room.ydoc);
    send(ws, encoding.toUint8Array(syncEncoder));

    // Send full doc state as sync step 2 directly
    const stateEncoder = encoding.createEncoder();
    encoding.writeVarUint(stateEncoder, MSG_SYNC);
    syncProtocol.writeSyncStep2(stateEncoder, room.ydoc);
    send(ws, encoding.toUint8Array(stateEncoder));

    // Send current awareness states
    const awarenessStates = room.awareness.getStates();
    if (awarenessStates.size > 0) {
      const awarenessEncoder = encoding.createEncoder();
      encoding.writeVarUint(awarenessEncoder, MSG_AWARENESS);
      encoding.writeVarUint8Array(
        awarenessEncoder,
        awarenessProtocol.encodeAwarenessUpdate(
          room.awareness,
          Array.from(awarenessStates.keys())
        )
      );
      send(ws, encoding.toUint8Array(awarenessEncoder));
    }

    // Process any messages that arrived while we were loading
    console.log(`Processing ${messageQueue.length} queued messages for ${user.username}`);
    for (const data of messageQueue) {
      processMessage(data, ws, room, conn);
    }
    messageQueue.length = 0;

    ws.on("close", async () => {
      console.log(`User ${user.username} disconnected from doc ${docId.slice(0, 8)}...`);
      room.connections.delete(conn);
      await presenceService.removePresence(docId, user.id);

      if (room.connections.size === 0) {
        await cleanupRoom(docId);
      }
    });

    ws.on("error", (err) => {
      console.error(`WS error for user ${user.username}:`, err);
    });

    ws.isAlive = true;
    ws.on("pong", () => { ws.isAlive = true; });
  });

  const heartbeat = setInterval(() => {
    wss.clients.forEach((ws) => {
      if (ws.isAlive === false) return ws.terminate();
      ws.isAlive = false;
      ws.ping();
    });
  }, 30000);

  wss.on("close", () => clearInterval(heartbeat));

  console.log("✓ WebSocket server initialized");

  return {
    wss,
    docs: {
      get: (id) => docRooms.get(id)?.ydoc,
      has: (id) => docRooms.has(id),
    },
  };
}

module.exports = { setupWebSocket };