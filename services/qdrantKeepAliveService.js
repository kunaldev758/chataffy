const { QdrantClient } = require("@qdrant/js-client-rest");

/**
 * Lightweight GET /collections ping so Qdrant Cloud free-tier
 * inactivity timer resets. Failures are logged and never thrown.
 */
async function pingQdrantKeepAlive() {
  const url = process.env.QDRANT_URL;
  const apiKey = process.env.QDRANT_API_KEY;

  if (!url || !apiKey) {
    console.warn(
      "[qdrant-keepalive] skipped: QDRANT_URL or QDRANT_API_KEY is missing",
    );
    return { success: false, skipped: true };
  }

  try {
    const client = new QdrantClient({
      url,
      apiKey,
      checkCompatibility: false,
    });
    await client.getCollections();
    console.log("[qdrant-keepalive] ping success");
    return { success: true };
  } catch (error) {
    console.error("[qdrant-keepalive] ping failed:", error.message);
    return { success: false, error: error.message };
  }
}

module.exports = { pingQdrantKeepAlive };
