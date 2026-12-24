import assert from "node:assert/strict";
import { test } from "node:test";

import { readActivity } from "#controllers/activityLogController.js";
import { getNotifications } from "#controllers/notificationController.js";
import ActivityLog from "#models/ActivityLog.js";
import Notification from "#models/Notification.js";

const invoke = async (controller, ownerId, params = {}) => {
  const response = {
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(body) {
      this.body = body;
    },
  };

  await controller({ user: { _id: ownerId }, params }, response);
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
