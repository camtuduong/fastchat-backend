import assert from "node:assert/strict";
import console from "node:console";
import { test } from "node:test";

import { readActivity } from "#controllers/activityLogController.js";
import { sendMessage } from "#controllers/messageController.js";
import { getNotifications } from "#controllers/notificationController.js";
import ActivityLog from "#models/ActivityLog.js";
import Conversation from "#models/Conversation.js";
import Message from "#models/Message.js";
import Notification from "#models/Notification.js";
import { syncUnreadCount } from "#utils/activityHelper.js";

test("syncUnreadCount warns and returns the tenth write when counts keep changing", async (t) => {
  const ownerId = "000000000000000000000001";
  const writes = [];
  let count = 0;
  const countDocuments = t.mock.method(
    ActivityLog,
    "countDocuments",
    async () => count++,
  );
  t.mock.method(Notification, "findOneAndUpdate", async (filter, update) => {
    const notification = { ownerId: filter.ownerId, ...update.$set };
    writes.push(notification);
    return notification;
  });
  const warn = t.mock.method(console, "warn", () => {});

  const notification = await syncUnreadCount(ownerId);

  assert.equal(writes.length, 10);
  assert.equal(countDocuments.mock.callCount(), 11);
  assert.strictEqual(notification, writes[9]);
  assert.equal(notification.unReadCount, 9);
  assert.equal(warn.mock.callCount(), 1);
});

test("syncUnreadCount propagates a notification write error", async (t) => {
  const error = new Error("MongoDB write failed");
  t.mock.method(ActivityLog, "countDocuments", async () => 1);
  t.mock.method(Notification, "findOneAndUpdate", async () => {
    throw error;
  });

  await assert.rejects(
    syncUnreadCount("000000000000000000000001"),
    (actual) => actual === error,
  );
});

const invoke = async (controller, ownerId, params = {}, request = {}) => {
  const response = {
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(body) {
      this.body = body;
    },
  };

  await controller({ user: { _id: ownerId }, params, ...request }, response);
  return response;
};

test("two interleaved PATCH requests repair a stale unread count", async (t) => {
  const ownerId = "000000000000000000000001";
  const first = "000000000000000000000002";
  const second = "000000000000000000000003";
  const third = "000000000000000000000004";
  const unread = new Set([first, second, third]);
  const writes = [];
  let storedCount = 3;

  let signalFirstWrite;
  const firstWritePending = new Promise((resolve) => {
    signalFirstWrite = resolve;
  });
  let resumeFirstWrite;
  const firstWriteReleased = new Promise((resolve) => {
    resumeFirstWrite = resolve;
  });

  t.mock.method(ActivityLog, "findOneAndUpdate", (filter) => {
    assert.equal(filter.ownerId, ownerId);
    return unread.delete(filter._id) ? { _id: filter._id } : null;
  });
  t.mock.method(ActivityLog, "countDocuments", (filter) => {
    assert.deepEqual(filter, { ownerId, isRead: { $ne: true } });
    return unread.size;
  });
  t.mock.method(Notification, "findOneAndUpdate", async (filter, update) => {
    assert.deepEqual(filter, { ownerId });
    if (update.$set) {
      const { unReadCount } = update.$set;
      if (unReadCount === 2) {
        signalFirstWrite();
        await firstWriteReleased;
      }
      writes.push(unReadCount);
      storedCount = unReadCount;
    }
    return { ownerId, unReadCount: storedCount };
  });

  const patchA = invoke(readActivity, ownerId, { activityId: first });
  await Promise.race([
    firstWritePending,
    patchA.then(() => assert.fail("PATCH A finished before its write paused")),
  ]);

  let resultB;
  try {
    resultB = await invoke(readActivity, ownerId, { activityId: second });
  } finally {
    resumeFirstWrite();
  }

  const resultA = await patchA;
  const resultGet = await invoke(getNotifications, ownerId);
  assert.equal(resultA.statusCode, 200);
  assert.equal(resultB.statusCode, 200);
  assert.equal(resultGet.statusCode, 200);
  assert.deepEqual(writes, [1, 2, 1]);
  assert.equal(resultA.body.unReadCount, 1);
  assert.equal(resultB.body.unReadCount, 1);
  assert.equal(storedCount, 1);
  assert.equal(resultGet.body.unReadCount, 1);
});

test("a mention interleaved with PATCH preserves the stored unread count", async (t) => {
  const ownerId = "000000000000000000000001";
  const first = "000000000000000000000002";
  const senderId = "000000000000000000000005";
  const notificationId = "notification";
  const unread = new Set([first, "second", "third"]);
  const events = [];
  let storedCount = 3;
  const message = { _id: "message", sender: { userId: senderId } };
  const conversation = {
    _id: "conversation",
    participants: [{ userId: senderId, set() {} }],
    unreadCount: new Map(),
    set(fields) {
      Object.assign(this, fields);
    },
    async save() {},
  };

  const { promise: activityCreated, resolve: signalActivityCreated } =
    Promise.withResolvers();
  const { promise: activityReleased, resolve: releaseActivity } =
    Promise.withResolvers();

  t.mock.method(Conversation, "findById", async () => conversation);
  t.mock.method(Message, "create", async () => message);
  t.mock.method(Message, "aggregate", async () => [message]);
  t.mock.method(Notification, "findOne", () => ({
    _id: notificationId,
    ownerId,
    unReadCount: storedCount,
    async save() {
      storedCount = this.unReadCount;
    },
  }));
  t.mock.method(ActivityLog, "create", async (activity) => {
    assert.equal(activity.notificationId, notificationId);
    assert.equal(activity.ownerId, ownerId);
    assert.equal(activity.type, "mention");
    unread.add("mention");
    signalActivityCreated();
    await activityReleased;
  });
  t.mock.method(ActivityLog, "findOneAndUpdate", (filter) => {
    assert.equal(filter.ownerId, ownerId);
    return unread.delete(filter._id) ? { _id: filter._id } : null;
  });
  t.mock.method(ActivityLog, "countDocuments", (filter) => {
    assert.deepEqual(filter, { ownerId, isRead: { $ne: true } });
    return unread.size;
  });
  t.mock.method(Notification, "findOneAndUpdate", (filter, update) => {
    assert.deepEqual(filter, { ownerId });
    if (update.$set) storedCount = update.$set.unReadCount;
    return { ownerId, unReadCount: storedCount };
  });

  const mention = invoke(
    sendMessage,
    senderId,
    {},
    {
      body: {
        conversationId: conversation._id,
        content: "@recipient",
        mentionedUserIds: [ownerId],
      },
      app: {
        get: () => ({
          to: (room) => ({
            emit: (event, payload) => events.push({ room, event, payload }),
          }),
        }),
      },
    },
  );

  await Promise.race([
    activityCreated,
    mention.then(() =>
      assert.fail("Mention finished before its activity paused"),
    ),
  ]);

  let patch;
  try {
    patch = await invoke(readActivity, ownerId, { activityId: first });
  } finally {
    releaseActivity();
  }

  const sent = await mention;
  const notification = await invoke(getNotifications, ownerId);
  assert.equal(patch.statusCode, 200);
  assert.equal(patch.body.unReadCount, 3);
  assert.equal(sent.statusCode, 201);
  assert.equal(notification.statusCode, 200);
  assert.equal(storedCount, 3);
  assert.equal(notification.body.unReadCount, 3);
  assert.deepEqual(
    events.filter(({ event }) => event === "activity-logs"),
    [
      {
        room: `user:${ownerId}`,
        event: "activity-logs",
        payload: { activity: message, unReadCount: 3 },
      },
    ],
  );
});
