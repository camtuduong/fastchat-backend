import assert from "node:assert/strict";
import { test } from "node:test";

import { getAllActivityLogs } from "#controllers/activityLogController.js";
import {
  acceptFriendRequest,
  cancelFriendRequest,
  declineFriendRequest,
  sendFriendRequest,
} from "#controllers/friendController.js";
import ActivityLog from "#models/ActivityLog.js";
import Friend from "#models/Friend.js";
import FriendRequest from "#models/FriendRequest.js";
import Notification from "#models/Notification.js";
import User from "#models/User.js";

const sender = "000000000000000000000001";
const recipient = "000000000000000000000002";
const requestId = "000000000000000000000003";
const notificationId = "000000000000000000000004";

for (const [action, actor, markRead, cancelDuringSend, failSync] of [
  [acceptFriendRequest, recipient, false],
  [declineFriendRequest, recipient, true],
  [cancelFriendRequest, sender, false],
  [cancelFriendRequest, sender, false, true],
  [cancelFriendRequest, sender, false, true, true],
]) {
  const scenario = cancelDuringSend ? "cancel during send" : action.name;
  const syncFailure = failSync ? " with unread count failure" : "";
  test(`friend request activity lifecycle with ${scenario}${syncFailure}`, async (t) => {
    const request = { _id: requestId, fromUserId: sender, toUserId: recipient };
    const mention = {
      type: "mention",
      idToLink: requestId,
      ownerId: recipient,
    };
    let logs = [mention];
    const events = [];
    let notification;
    let pendingRequest;
    const notificationLookup = Promise.withResolvers();
    const resumeSend = Promise.withResolvers();
    const syncError = new Error("Unread count query failed");
    const logError = t.mock.method(globalThis.console, "error", () => {});

    t.mock.method(User, "findById", () => ({
      select: () => ({ _id: sender }),
    }));
    t.mock.method(Friend, "findOne", () => null);
    t.mock.method(Friend, "create", () => ({}));
    t.mock.method(FriendRequest, "findOne", () => null);
    t.mock.method(FriendRequest, "create", () => {
      pendingRequest = request;
      return request;
    });
    t.mock.method(FriendRequest, "findById", () => pendingRequest);
    t.mock.method(FriendRequest, "exists", () => pendingRequest);
    t.mock.method(FriendRequest, "findOneAndDelete", (filter) => {
      assert.deepEqual(filter, { _id: requestId, toUserId: recipient });
      pendingRequest = null;
      return request;
    });
    t.mock.method(FriendRequest, "findByIdAndDelete", () => request);
    t.mock.method(FriendRequest, "deleteOne", () => {
      pendingRequest = null;
      return { deletedCount: 1 };
    });
    t.mock.method(ActivityLog, "create", (fields) => {
      const activity = new ActivityLog(fields);
      logs.push(activity);
      return activity;
    });
    t.mock.method(ActivityLog, "aggregate", () =>
      logs.map((log) => log.toObject?.() ?? log),
    );
    t.mock.method(ActivityLog, "deleteMany", (filter) => {
      assert.deepEqual(filter, {
        ownerId: recipient,
        type: "received_friend_request",
        idToLink: requestId,
      });
      logs = logs.filter((log) => log.type !== filter.type);
    });
    t.mock.method(ActivityLog, "countDocuments", (filter) => {
      assert.deepEqual(filter, { ownerId: recipient, isRead: { $ne: true } });
      if (failSync && logs.length === 2) throw syncError;
      return logs.filter((log) => !log.isRead).length;
    });
    t.mock.method(
      Notification,
      "findOneAndUpdate",
      async (filter, update, options) => {
        assert.deepEqual(filter, { ownerId: recipient });
        assert.equal(options.upsert, true);
        if (cancelDuringSend && !update.$set) {
          notificationLookup.resolve();
          await resumeSend.promise;
        }
        notification ??= { _id: notificationId, ...update.$setOnInsert };
        Object.assign(notification, update.$set);
        return notification;
      },
    );

    const invoke = async (controller, userId) => {
      const res = {
        status(code) {
          this.code = code;
          return this;
        },
        json(body) {
          this.body = body;
        },
      };
      await controller(
        {
          user: { _id: userId },
          params: { requestId, notificationId },
          body: { toUserId: recipient },
          app: {
            get(key) {
              assert.equal(key, "io");
              return {
                to: (room) => ({
                  emit: (name, payload) => events.push({ room, name, payload }),
                }),
              };
            },
          },
        },
        res,
      );
      return res;
    };

    if (cancelDuringSend) {
      const send = invoke(sendFriendRequest, sender);
      await notificationLookup.promise;
      try {
        assert.equal((await invoke(cancelFriendRequest, sender)).code, 200);
      } finally {
        resumeSend.resolve();
        assert.equal((await send).code, 201);
      }
      assert.equal(pendingRequest, null);
      if (failSync) {
        assert.equal(logError.mock.callCount(), 1);
        assert.equal(logError.mock.calls[0].arguments[1], syncError);
      }
      assert.deepEqual((await invoke(getAllActivityLogs, recipient)).body, [
        mention,
      ]);
      assert.deepEqual(logs, [mention]);
      assert.equal(notification.unReadCount, 1);
      assert.ok(events.length > 0);
      for (const { payload } of events) {
        assert.deepEqual(payload, { activity: null, unReadCount: 1 });
      }
      return;
    }

    assert.equal((await invoke(sendFriendRequest, sender)).code, 201);
    assert.equal(logs.length, 2);
    assert.equal(String(logs[1].notificationId), notificationId);
    const [{ room, name, payload }] = events;
    assert.equal(room, `user:${recipient}`);
    assert.equal(name, "activity-logs");
    assert.equal(payload.unReadCount, 2);
    assert.equal(payload.activity.requestId, requestId);
    assert.equal(payload.activity.idToLink, requestId);
    assert.equal(payload.activity.type, "received_friend_request");
    assert.equal(String(payload.activity.sender.userId), sender);
    assert.equal(payload.activity.isRead, false);
    assert.ok(payload.activity._id);
    assert.ok(payload.activity.createdAt instanceof Date);

    const list = await invoke(getAllActivityLogs, recipient);
    assert.equal(list.code, 200);
    assert.deepEqual(list.body[0], mention);
    assert.equal(list.body[1].requestId, requestId);
    assert.equal(list.body[1].idToLink, requestId);

    if (markRead) {
      logs[1].isRead = true;
      notification.unReadCount = 1;
    }
    assert.equal((await invoke(action, actor)).code, 200);
    assert.deepEqual(logs, [mention]);
    assert.equal(notification.unReadCount, 1);
    assert.deepEqual(events[1], {
      room: `user:${recipient}`,
      name: "activity-logs",
      payload: { activity: null, unReadCount: 1 },
    });
  });
}

test("accept restores the deleted request when creating the friendship fails", async (t) => {
  const request = {
    _id: requestId,
    fromUserId: sender,
    toUserId: recipient,
    message: "Hello",
    createdAt: new Date(0),
    updatedAt: new Date(1),
    __v: 0,
  };
  const failure = new Error("Friend creation failed");
  t.mock.method(FriendRequest, "findById", () => request);
  t.mock.method(FriendRequest, "findOneAndDelete", () => request);
  t.mock.method(Friend, "create", () => {
    throw failure;
  });
  const restore = t.mock.method(
    FriendRequest.collection,
    "insertOne",
    () => {},
  );
  const cleanup = t.mock.method(ActivityLog, "deleteMany", () => {});
  const log = t.mock.method(globalThis.console, "error", () => {});
  const res = {
    status(code) {
      assert.equal(code, 500);
      return this;
    },
    json(body) {
      return body;
    },
  };

  const body = await acceptFriendRequest(
    { params: { requestId }, user: { _id: recipient } },
    res,
  );

  assert.deepEqual(body, { message: "Internal server error" });
  assert.equal(restore.mock.callCount(), 1);
  assert.deepEqual(restore.mock.calls[0].arguments, [request]);
  assert.equal(cleanup.mock.callCount(), 0);
  assert.deepEqual(log.mock.calls[0].arguments, [failure]);
});

test("failed accept keeps a concurrent replacement and removes the old activity", async (t) => {
  const original = {
    _id: requestId,
    fromUserId: sender,
    toUserId: recipient,
    message: "Original",
  };
  const replacementId = "000000000000000000000005";
  const activities = [{ idToLink: requestId }];
  let pendingRequest = original;
  const creatingFriend = Promise.withResolvers();
  const resumeAccept = Promise.withResolvers();
  const failure = new Error("Friend creation failed");

  t.mock.method(User, "findById", () => ({ _id: recipient }));
  t.mock.method(Friend, "findOne", () => null);
  t.mock.method(FriendRequest, "findById", () => pendingRequest);
  t.mock.method(FriendRequest, "findOne", () => pendingRequest);
  t.mock.method(FriendRequest, "exists", () => pendingRequest);
  t.mock.method(FriendRequest, "findOneAndDelete", () => {
    pendingRequest = null;
    return original;
  });
  t.mock.method(FriendRequest, "create", (data) => {
    pendingRequest = { ...data, _id: replacementId };
    return pendingRequest;
  });
  t.mock.method(Friend, "create", async () => {
    creatingFriend.resolve();
    await resumeAccept.promise;
    throw failure;
  });
  const restore = t.mock.method(
    FriendRequest.collection,
    "insertOne",
    (data) => {
      assert.deepEqual(data, original);
      assert.equal(pendingRequest?._id, replacementId);
      throw Object.assign(new Error("Duplicate request"), { code: 11000 });
    },
  );
  t.mock.method(ActivityLog, "create", (fields) => {
    activities.push(fields);
    return { toObject: () => fields };
  });
  const cleanup = t.mock.method(ActivityLog, "deleteMany", ({ idToLink }) => {
    const index = activities.findIndex(
      (activity) => activity.idToLink === idToLink,
    );
    if (index >= 0) activities.splice(index, 1);
  });
  t.mock.method(ActivityLog, "countDocuments", () => activities.length);
  t.mock.method(Notification, "findOneAndUpdate", () => ({
    _id: notificationId,
    unReadCount: activities.length,
  }));
  const log = t.mock.method(globalThis.console, "error", () => {});

  const invoke = async (handler, userId) => {
    const res = {
      status(code) {
        this.code = code;
        return this;
      },
      json(body) {
        return { code: this.code, body };
      },
    };
    return handler(
      {
        user: { _id: userId },
        params: { requestId },
        body: { toUserId: recipient, message: "Replacement" },
        app: { get: () => ({ to: () => ({ emit() {} }) }) },
      },
      res,
    );
  };

  const accept = invoke(acceptFriendRequest, recipient);
  await creatingFriend.promise;
  const send = await invoke(sendFriendRequest, sender);
  resumeAccept.resolve();
  assert.deepEqual(await accept, {
    code: 500,
    body: { message: "Internal server error" },
  });
  assert.equal(send.code, 201);
  assert.deepEqual(pendingRequest, {
    _id: replacementId,
    fromUserId: sender,
    toUserId: recipient,
    message: "Replacement",
  });
  assert.equal(restore.mock.callCount(), 1);
  assert.equal(cleanup.mock.callCount(), 1);
  assert.deepEqual(cleanup.mock.calls[0].arguments, [
    {
      ownerId: recipient,
      type: "received_friend_request",
      idToLink: requestId,
    },
  ]);
  assert.deepEqual(
    activities.map(({ idToLink }) => idToLink),
    [replacementId],
  );
  assert.deepEqual(
    log.mock.calls.map(({ arguments: args }) => args),
    [[failure]],
  );
});
