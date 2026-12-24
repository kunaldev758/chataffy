const path = require("path");
const fs = require("fs");
const dotenv = require("dotenv");
const mongoose = require("mongoose");

dotenv.config({ path: path.join(__dirname, "..", ".env") });

const User = require("../models/User");
const Client = require("../models/Client");
const Agent = require("../models/Agent");
const HumanAgent = require("../models/HumanAgent");
const Widget = require("../models/Widget");
const TrainingList = require("../models/OpenaiTrainingList");
const TrainingListFreeUsers = require("../models/TrainingListFreeUsers");

const APPLY = process.argv.includes("--apply");
const SKIP_QDRANT = process.argv.includes("--skip-qdrant");

const GLOBAL_COLLECTIONS = new Set([
  "aimodels",
  "aimodelscategories",
  "gptmodels",
  "plans",
  "scrapeproxysettings",
  "superadmins",
]);

const USER_OWNED_COLLECTIONS = [
  "agents",
  "blockedvisitorips",
  "blogposts",
  "blogpublishingjobs",
  "blogs",
  "chatmessages",
  "chattranscriptsettings",
  "clients",
  "conversations",
  "conversationtags",
  "humanagents",
  "impersonationsessions",
  "notifications",
  "openaiusages",
  "payments",
  "qdrantusages",
  "stores",
  "traininglistfreeusers",
  "traininglists",
  "urls",
  "usersessions",
  "visitors",
  "websitedatas",
  "widgets",
  "wixconnections",
  "wordpressconnections",
];

function printUsage() {
  console.log(`
Delete all data for one user.

Usage:
  node scripts/delete-user-data.js <email-or-userId>
  node scripts/delete-user-data.js --email <email>
  node scripts/delete-user-data.js --userId <id>
  node scripts/delete-user-data.js <email-or-userId> --apply

Flags:
  --apply         Actually delete. Without this flag the script only prints counts.
  --skip-qdrant   Do not delete Qdrant vector collections.
`);
}

function parseArgs(argv) {
  const args = argv.slice(2).filter((arg) => !arg.startsWith("--"));
  const flags = {};
  for (let i = 2; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--email" || token === "--userId" || token === "--id") {
      flags[token.slice(2)] = argv[i + 1];
      i += 1;
    }
  }
  const positional = args.find(
    (value) => value !== flags.email && value !== flags.userId && value !== flags.id,
  );
  return {
    email: flags.email || null,
    userId: flags.userId || flags.id || null,
    positional: positional || null,
  };
}

function looksLikeEmail(value) {
  return typeof value === "string" && value.includes("@");
}

function looksLikeObjectId(value) {
  return mongoose.Types.ObjectId.isValid(value) && String(new mongoose.Types.ObjectId(value)) === String(value);
}

function toObjectId(value) {
  return new mongoose.Types.ObjectId(String(value));
}

function userIdQuery(userId) {
  const idStr = String(userId);
  const clauses = [{ userId: idStr }];
  if (looksLikeObjectId(idStr)) {
    clauses.push({ userId: toObjectId(idStr) });
  }
  return { $or: clauses };
}

function relatedQuery(userId, extra = {}) {
  const query = userIdQuery(userId);
  const extras = Object.entries(extra)
    .filter(([, ids]) => Array.isArray(ids) && ids.length > 0)
    .map(([field, ids]) => ({ [field]: { $in: ids } }));
  if (extras.length === 0) return query;
  return { $or: [...query.$or, ...extras] };
}

async function resolveUser({ email, userId, positional }) {
  const input = userId || email || positional;
  if (!input) {
    printUsage();
    throw new Error("Pass a user email or user id.");
  }

  const trimmed = String(input).trim();
  let user = null;

  if (looksLikeObjectId(trimmed) && !looksLikeEmail(trimmed)) {
    user = await User.findById(trimmed);
    if (!user) {
      const client = await Client.findById(trimmed);
      if (client?.userId) user = await User.findById(client.userId);
    }
  }

  if (!user && looksLikeEmail(trimmed)) {
    const normalized = trimmed.toLowerCase();
    user = await User.findOne({ email: normalized });
    if (!user) {
      const client = await Client.findOne({ email: normalized });
      if (client?.userId) user = await User.findById(client.userId);
    }
    if (!user) {
      const humanAgent = await HumanAgent.findOne({ email: normalized });
      if (humanAgent) {
        throw new Error(
          `That email belongs to a human agent, not the account owner. Pass the owner user id (${humanAgent.userId}) or owner email.`,
        );
      }
    }
  }

  if (!user && looksLikeObjectId(trimmed)) {
    const humanAgent = await HumanAgent.findById(trimmed);
    if (humanAgent) {
      throw new Error(
        `That id belongs to a human agent, not the account owner. Pass the owner user id (${humanAgent.userId}).`,
      );
    }
  }

  if (!user) {
    throw new Error(`No user found for "${trimmed}".`);
  }

  return user;
}

async function collectionExists(db, name) {
  const found = await db.listCollections({ name }).toArray();
  return found.length > 0;
}

async function countAndMaybeDelete(db, name, query) {
  if (!(await collectionExists(db, name))) {
    return { collection: name, matched: 0, deleted: 0, skipped: true };
  }
  const collection = db.collection(name);
  const matched = await collection.countDocuments(query);
  let deleted = 0;
  if (APPLY && matched > 0) {
    const result = await collection.deleteMany(query);
    deleted = result.deletedCount || 0;
  }
  return { collection: name, matched, deleted, skipped: false };
}

function uploadsDir() {
  return path.join(__dirname, "..", "uploads");
}

function safeUploadPath(fileRef) {
  if (!fileRef || typeof fileRef !== "string") return null;
  const base = path.basename(fileRef.replace(/\\/g, "/"));
  if (!base || base === "." || base === "..") return null;
  const full = path.join(uploadsDir(), base);
  const resolvedUploads = path.resolve(uploadsDir());
  const resolvedFile = path.resolve(full);
  if (!resolvedFile.startsWith(resolvedUploads + path.sep) && resolvedFile !== resolvedUploads) {
    return null;
  }
  return resolvedFile;
}

const SHARED_UPLOAD_NAMES = new Set(["default-avatar.png"]);

async function isUploadReferencedElsewhere(filePath, userId) {
  const base = path.basename(filePath);
  const refs = [
    { $regex: `${base.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$` },
  ];
  const otherUser = { $nor: userIdQuery(userId).$or };
  const [paid, free, widget, humanAgent] = await Promise.all([
    TrainingList.exists({ ...otherUser, fileName: refs[0] }),
    TrainingListFreeUsers.exists({ ...otherUser, fileName: refs[0] }),
    Widget.exists({ userId: { $ne: userId }, logo: refs[0] }),
    HumanAgent.exists({ userId: { $ne: userId }, avatar: refs[0] }),
  ]);
  return Boolean(paid || free || widget || humanAgent);
}

async function collectUploadFiles(userId) {
  const files = new Set();
  const [paid, free, widgets, humanAgents] = await Promise.all([
    TrainingList.find(userIdQuery(userId)).select("fileName").lean(),
    TrainingListFreeUsers.find(userIdQuery(userId)).select("fileName").lean(),
    Widget.find({ userId }).select("logo").lean(),
    HumanAgent.find({ userId }).select("avatar").lean(),
  ]);

  for (const row of [...paid, ...free]) {
    const resolved = safeUploadPath(row.fileName);
    if (resolved) files.add(resolved);
  }
  for (const widget of widgets) {
    const resolved = safeUploadPath(widget.logo);
    if (resolved) files.add(resolved);
  }
  for (const agent of humanAgents) {
    const resolved = safeUploadPath(agent.avatar);
    if (resolved) files.add(resolved);
  }

  const owned = [];
  for (const filePath of files) {
    if (!fs.existsSync(filePath)) continue;
    if (SHARED_UPLOAD_NAMES.has(path.basename(filePath))) continue;
    if (await isUploadReferencedElsewhere(filePath, userId)) continue;
    owned.push(filePath);
  }
  return owned;
}

async function deleteQdrantCollections(agents) {
  const names = [];
  for (const agent of agents) {
    if (agent.qdrantIndexName) names.push(agent.qdrantIndexName);
    if (agent.qdrantIndexNamePaid) names.push(agent.qdrantIndexNamePaid);
  }
  const unique = [...new Set(names.filter(Boolean))];
  if (unique.length === 0) return [];

  if (!process.env.QDRANT_URL) {
    return unique.map((name) => ({ name, status: "skipped-no-qdrant-url" }));
  }

  const QdrantVectorStoreManager = require("../services/QdrantService");
  const results = [];
  for (const name of unique) {
    try {
      const manager = new QdrantVectorStoreManager(name);
      const ok = await manager.deleteCollection();
      results.push({ name, status: ok ? "deleted" : "failed" });
    } catch (error) {
      results.push({ name, status: "failed", error: error.message });
    }
  }
  return results;
}

async function sweepUnknownCollections(db, userId, clientId, alreadyHandled) {
  const collections = await db.listCollections().toArray();
  const results = [];
  for (const { name } of collections) {
    if (GLOBAL_COLLECTIONS.has(name) || alreadyHandled.has(name) || name === "users") {
      continue;
    }
    const queryParts = [...userIdQuery(userId).$or];
    if (clientId) {
      queryParts.push({ clientId });
      queryParts.push({ clientId: String(clientId) });
    }
    const query = { $or: queryParts };
    const matched = await db.collection(name).countDocuments(query);
    if (matched === 0) continue;
    let deleted = 0;
    if (APPLY) {
      const result = await db.collection(name).deleteMany(query);
      deleted = result.deletedCount || 0;
    }
    results.push({ collection: name, matched, deleted, skipped: false, swept: true });
  }
  return results;
}

function printReport({ user, client, agents, humanAgents, rows, files, qdrant }) {
  console.log("");
  console.log(APPLY ? "DELETE MODE" : "DRY RUN (no data deleted)");
  console.log("----------------------------------------");
  console.log(`User id : ${user._id}`);
  console.log(`Email   : ${user.email}`);
  console.log(`Client  : ${client ? client._id : "(none)"}`);
  console.log(`Agents  : ${agents.length}`);
  console.log(`Human agents: ${humanAgents.length}`);
  console.log("");
  console.log("MongoDB collections:");
  for (const row of rows) {
    if (row.skipped) {
      console.log(`  ${row.collection}: collection missing`);
      continue;
    }
    const extra = row.swept ? " [sweep]" : "";
    if (APPLY) {
      console.log(`  ${row.collection}: matched ${row.matched}, deleted ${row.deleted}${extra}`);
    } else {
      console.log(`  ${row.collection}: ${row.matched}${extra}`);
    }
  }

  console.log("");
  console.log(`Upload files: ${files.length}`);
  for (const filePath of files) {
    console.log(`  ${path.basename(filePath)}`);
  }

  if (!SKIP_QDRANT) {
    console.log("");
    console.log("Qdrant collections:");
    if (!qdrant.length) {
      console.log("  (none)");
    } else {
      for (const item of qdrant) {
        console.log(`  ${item.name}: ${item.status}${item.error ? ` (${item.error})` : ""}`);
      }
    }
  }

  console.log("");
  if (!APPLY) {
    console.log("Re-run with --apply to permanently delete this data.");
  } else {
    console.log("Done.");
  }
}

async function main() {
  if (process.argv.includes("--help") || process.argv.includes("-h")) {
    printUsage();
    return;
  }

  if (!process.env.MONGODB_URI) {
    throw new Error("MONGODB_URI is required in chataffy/.env");
  }

  const parsed = parseArgs(process.argv);
  await mongoose.connect(process.env.MONGODB_URI, { autoIndex: false });
  const db = mongoose.connection.db;

  const user = await resolveUser(parsed);
  const userId = user._id;
  const client = await Client.findOne({ userId });
  const agents = await Agent.find({ userId }).select("_id qdrantIndexName qdrantIndexNamePaid").lean();
  const humanAgents = await HumanAgent.find({ userId }).select("_id").lean();
  const conversations = await db
    .collection("conversations")
    .find(userIdQuery(userId), { projection: { _id: 1 } })
    .toArray();

  const agentIds = agents.map((agent) => agent._id);
  const humanAgentIds = humanAgents.map((agent) => agent._id);
  const conversationIds = conversations.map((conversation) => conversation._id);

  const files = await collectUploadFiles(userId);
  const rows = [];
  const handled = new Set(["users", ...GLOBAL_COLLECTIONS]);

  const queries = {
    agents: userIdQuery(userId),
    blockedvisitorips: userIdQuery(userId),
    blogposts: userIdQuery(userId),
    blogpublishingjobs: userIdQuery(userId),
    blogs: userIdQuery(userId),
    chatmessages: relatedQuery(userId, {
      agentId: agentIds,
      conversation_id: conversationIds,
      humanAgentId: humanAgentIds,
    }),
    chattranscriptsettings: userIdQuery(userId),
    clients: {
      $or: [{ userId }, { userId: String(userId) }, { email: user.email }],
    },
    conversations: userIdQuery(userId),
    conversationtags: relatedQuery(userId, {
      agentId: agentIds,
      conversation: conversationIds,
    }),
    humanagents: userIdQuery(userId),
    impersonationsessions: relatedQuery(userId, {
      clientId: client ? [client._id] : [],
    }),
    notifications: relatedQuery(userId, {
      agentId: agentIds,
      conversationId: conversationIds,
      humanAgentId: humanAgentIds,
    }),
    openaiusages: relatedQuery(userId, { agentId: agentIds }),
    payments: userIdQuery(userId),
    qdrantusages: relatedQuery(userId, { agentId: agentIds }),
    stores: relatedQuery(userId, { clientId: client ? [client._id] : [] }),
    traininglistfreeusers: relatedQuery(userId, { agentId: agentIds }),
    traininglists: relatedQuery(userId, { agentId: agentIds }),
    urls: relatedQuery(userId, { agentId: agentIds }),
    usersessions: userIdQuery(userId),
    visitors: relatedQuery(userId, { agentId: agentIds }),
    websitedatas: relatedQuery(userId, { agentId: agentIds }),
    widgets: relatedQuery(userId, { agentId: agentIds }),
    wixconnections: userIdQuery(userId),
    wordpressconnections: userIdQuery(userId),
  };

  for (const name of USER_OWNED_COLLECTIONS) {
    handled.add(name);
    rows.push(await countAndMaybeDelete(db, name, queries[name] || userIdQuery(userId)));
  }

  if (await collectionExists(db, "contactus")) {
    handled.add("contactus");
    rows.push(await countAndMaybeDelete(db, "contactus", { email: user.email }));
  }

  rows.push(
    ...(await sweepUnknownCollections(db, userId, client?._id || null, handled)),
  );

  const userRow = await countAndMaybeDelete(db, "users", { _id: userId });
  rows.push(userRow);

  let qdrant = [];
  if (APPLY) {
    if (!SKIP_QDRANT) {
      qdrant = await deleteQdrantCollections(agents);
    }
    for (const filePath of files) {
      try {
        fs.unlinkSync(filePath);
      } catch (error) {
        console.warn(`Could not delete file ${path.basename(filePath)}: ${error.message}`);
      }
    }
  } else {
    qdrant = agents.flatMap((agent) =>
      [agent.qdrantIndexName, agent.qdrantIndexNamePaid]
        .filter(Boolean)
        .map((name) => ({ name, status: "would-delete" })),
    );
  }

  printReport({ user, client, agents, humanAgents, rows, files, qdrant });
}

main()
  .catch((error) => {
    console.error(error.message || error);
    process.exitCode = 1;
  })
  .finally(async () => {
    if (mongoose.connection.readyState !== 0) {
      await mongoose.disconnect();
    }
  });
