const redis = require("../config/redis");

const PRESENCE_TTL = 30; // Seconds before a user is considered offline

/**
 * Set a user as present in a document
 */
async function setPresence(docId, userId, userData) {
  const key = `presence:${docId}`;
  const userKey = `user:${userId}`;

  try {
    await redis.hset(key, userKey, JSON.stringify({
      userId,
      username: userData.username,
      avatarColor: userData.avatarColor || "#6366f1",
      cursor: userData.cursor || null,
      lastSeen: Date.now(),
    }));
    await redis.expire(key, PRESENCE_TTL * 10);
  } catch (err) {
    console.error("Set presence error:", err);
  }
}

/**
 * Update cursor position for a user in a document
 */
async function updateCursor(docId, userId, cursor) {
  const key = `presence:${docId}`;
  const userKey = `user:${userId}`;

  try {
    const existing = await redis.hget(key, userKey);
    if (existing) {
      const data = JSON.parse(existing);
      data.cursor = cursor;
      data.lastSeen = Date.now();
      await redis.hset(key, userKey, JSON.stringify(data));
    }
  } catch (err) {
    console.error("Update cursor error:", err);
  }
}

/**
 * Remove a user's presence from a document
 */
async function removePresence(docId, userId) {
  const key = `presence:${docId}`;
  const userKey = `user:${userId}`;

  try {
    await redis.hdel(key, userKey);
  } catch (err) {
    console.error("Remove presence error:", err);
  }
}

/**
 * Get all present users in a document
 */
async function getPresence(docId) {
  const key = `presence:${docId}`;

  try {
    const all = await redis.hgetall(key);
    const users = [];
    const now = Date.now();

    for (const [, value] of Object.entries(all)) {
      const data = JSON.parse(value);
      // Only include users seen in the last 30 seconds
      if (now - data.lastSeen < PRESENCE_TTL * 1000) {
        users.push(data);
      }
    }

    return users;
  } catch (err) {
    console.error("Get presence error:", err);
    return [];
  }
}

module.exports = {
  setPresence,
  updateCursor,
  removePresence,
  getPresence,
};
