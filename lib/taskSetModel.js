import clientPromise from "./mongodb";
import { ObjectId } from "mongodb";
import { getVipTasksPerSet } from "./vipModel";

const DB_NAME = process.env.MONGODB_DB_NAME || "saffron";

async function getTaskSetsCollection() {
  const client = await clientPromise;
  return client.db(DB_NAME).collection("userTaskSets");
}

async function getTasksCollection() {
  const client = await clientPromise;
  return client.db(DB_NAME).collection("tasks");
}

export async function initializeUserTaskSet(uid, setNumber = 1, options = {}) {
  const collection = await getTaskSetsCollection();
  
  const existing = await collection.findOne({ uid, setNumber });
  if (existing) return existing;

  const taskSet = {
    uid,
    setNumber,
    currentPosition: 0,
    completedTasks: 0,
    totalTasks: options.totalTasks || getVipTasksPerSet(options.vipLevel || null),
    createdAt: new Date(),
    updatedAt: new Date(),
  };

  const result = await collection.insertOne(taskSet);
  return { ...taskSet, _id: result.insertedId };
}

export async function getUserTaskSetProgress(uid) {
  const collection = await getTaskSetsCollection();
  return collection.findOne({ uid }, { sort: { setNumber: -1 } });
}

export async function updateTaskSetProgress(uid, setNumber) {
  const collection = await getTaskSetsCollection();
  
  return collection.findOneAndUpdate(
    { uid, setNumber },
    { $inc: { completedTasks: 1, currentPosition: 1 }, $set: { updatedAt: new Date() } },
    { returnDocument: "after" }
  );
}

export async function getNextAvailableTask(uid, setNumber) {
  const tasksCol = await getTasksCollection();
  const setProgress = await getUserTaskSetProgress(uid);
  
  if (!setProgress) {
    await initializeUserTaskSet(uid, setNumber);
  }

  const currentPos = setProgress?.currentPosition || 0;
  const task = await tasksCol.findOne({
    assigneeUid: uid,
    setNumber,
    position: currentPos + 1,
  });

  return task;
}

export async function canCompleteTask(uid, taskId) {
  const tasksCol = await getTasksCollection();
  const task = await tasksCol.findOne({ _id: new ObjectId(taskId) });

  if (!task || task.assigneeUid !== uid) return false;
  if (task.status === "completed") return false;

  const setProgress = await getUserTaskSetProgress(uid);
  if (!setProgress) return false;

  return setProgress.currentPosition + 1 === task.position;
}

export async function completeTaskInSet(uid, taskId) {
  const tasksCol = await getTasksCollection();
  const task = await tasksCol.findOne({ _id: new ObjectId(taskId) });

  if (!task || task.assigneeUid !== uid || task.status === "completed") {
    return null;
  }

  await tasksCol.updateOne(
    { _id: new ObjectId(taskId) },
    { $set: { status: "completed", completedAt: new Date(), updatedAt: new Date() } }
  );

  return updateTaskSetProgress(uid, task.setNumber);
}

export async function isSetComplete(uid, setNumber) {
  const collection = await getTaskSetsCollection();
  const setProgress = await collection.findOne({ uid, setNumber });
  return setProgress && setProgress.completedTasks === setProgress.totalTasks;
}

export const DAILY_SET_LIMIT = 3;

const DAY_MS = 24 * 60 * 60 * 1000;

export async function markSetCompletedToday(uid, setNumber, session = null) {
  const collection = await getTaskSetsCollection();
  const options = session ? { session } : {};
  return collection.updateOne(
    { uid, setNumber },
    { $set: { status: "completed", completedAt: new Date(), updatedAt: new Date() } },
    options
  );
}

export async function getDailyLimitStatus(uid) {
  const collection = await getTaskSetsCollection();
  const now = new Date();
  const windowStart = new Date(now.getTime() - DAY_MS);

  // Count sets completed within the last 24 hours (rolling window).
  const windowQuery = {
    uid,
    status: "completed",
    completedAt: { $gte: windowStart },
  };

  const completedInWindow = (await collection.distinct("setNumber", windowQuery)).length;

  if (completedInWindow < DAILY_SET_LIMIT) {
    return {
      reached: false,
      completedToday: completedInWindow,
      limit: DAILY_SET_LIMIT,
      nextAvailableAt: null,
      message: "",
    };
  }

  // Three sets completed within the last 24h: enforce a 24-hour cooldown that
  // begins when the last (most recent) of those sets was completed.
  const latest = await collection.findOne(windowQuery, { sort: { completedAt: -1 } });
  const lastCompletion = latest?.completedAt || now;
  const cooldownEnd = new Date(new Date(lastCompletion).getTime() + DAY_MS);

  if (now < cooldownEnd) {
    return {
      reached: true,
      completedToday: completedInWindow,
      limit: DAILY_SET_LIMIT,
      nextAvailableAt: cooldownEnd.toISOString(),
      message: "Try again in 24 hours.",
    };
  }

  return {
    reached: false,
    completedToday: completedInWindow,
    limit: DAILY_SET_LIMIT,
    nextAvailableAt: null,
    message: "",
  };
}
