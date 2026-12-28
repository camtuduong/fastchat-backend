/* global AbortSignal, clearTimeout, fetch, process, setTimeout, URL */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import mongoose from "mongoose";

import ActivityLog from "#models/ActivityLog.js";
import Conversation from "#models/Conversation.js";
import Friend from "#models/Friend.js";
import FriendRequest from "#models/FriendRequest.js";
import Message from "#models/Message.js";
import Notification from "#models/Notification.js";
import User from "#models/User.js";

const uri = process.env.MONGODB_URI_TEST;
assert.ok(uri, "MONGODB_URI_TEST is required");
const client = new mongoose.mongo.MongoClient(uri);
assert.ok(
  client.db().databaseName.endsWith("_test"),
  "MONGODB_URI_TEST database name must end in _test",
);

async function startServer(t) {
  const cwd = await mkdtemp(join(tmpdir(), "fastchat-integration-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await copyFile(
    new URL("../swagger.json", import.meta.url),
    join(cwd, "swagger.json"),
  );

  const listener = createServer().listen(0, "127.0.0.1");
  await once(listener, "listening");
  const { port } = listener.address();
  await new Promise((resolve, reject) => {
    listener.close((error) => (error ? reject(error) : resolve()));
  });

  const child = spawn(
    process.execPath,
    [fileURLToPath(new URL("../src/server.js", import.meta.url))],
    {
      cwd,
      env: {
        NODE_ENV: "test",
        PORT: String(port),
        MONGODB_URI: uri,
        ACCESS_TOKEN_SECRET: randomUUID(),
        CLOUDINARY_CLOUD_NAME: "integration-test",
        CLOUDINARY_API_KEY: randomUUID(),
        CLOUDINARY_API_SECRET: randomUUID(),
        GOOGLE_CLIENT_ID: "integration-test",
        GOOGLE_CLIENT_SECRET: randomUUID(),
        KLIPY_API_KEY_01: "integration-test",
        KLIPY_API_KEY_02: "integration-test",
        KLIPY_URL: "http://127.0.0.1:1",
      },
    },
  );
  const closed = new Promise((resolve) => child.once("close", resolve));
  t.after(async () => {
    child.kill("SIGKILL");
    await closed;
  });
  child.stderr.pipe(process.stderr);
  child.stdout.setEncoding("utf8");

  let timeout;
  await new Promise((resolve, reject) => {
    timeout = setTimeout(
      () => reject(new Error("Backend startup timed out")),
      15000,
    );
    child.once("error", reject);
    void closed.then((code) =>
      reject(new Error(`Backend exited during startup (${code})`)),
    );
    let output = "";
    child.stdout.on("data", (chunk) => {
      output += chunk;
      if (output.includes(`Server is running on port ${port}`)) resolve();
    });
  }).finally(() => clearTimeout(timeout));
  return `http://127.0.0.1:${port}/api`;
}

test("API integration with MongoDB", { timeout: 60000 }, async (t) => {
  const base = await startServer(t);

  t.after(async () => {
    try {
      if (mongoose.connection.readyState === 1) {
        await mongoose.connection.dropDatabase();
      }
    } finally {
      await mongoose.disconnect();
    }
  });
  await mongoose.connect(uri, { serverSelectionTimeoutMS: 5000 });
  await Promise.all([User.init(), Notification.init()]);

  async function fetchApi(method, path, token, body) {
    const headers = {};
    if (token) headers.Authorization = `Bearer ${token}`;
    if (body !== undefined) headers["Content-Type"] = "application/json";
    return fetch(base + path, {
      method,
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(5000),
    });
  }

  async function request(method, path, status, token, body) {
    const response = await fetchApi(method, path, token, body);
    const content = await response.text();
    assert.equal(response.status, status, `${method} ${path}: ${content}`);
    return content ? JSON.parse(content) : undefined;
  }

  async function registerAndSignIn(username) {
    const password = randomUUID();
    await request("POST", "/auth/signup", 204, undefined, {
      username,
      password,
      email: `${username}@example.test`,
      firstName: "Integration",
      lastName: "User",
    });
    const { accessToken } = await request(
      "POST",
      "/auth/signin",
      200,
      undefined,
      {
        username,
        password,
      },
    );
    assert.ok(accessToken);
    const user = await User.findOne({ username }).orFail();
    return { token: accessToken, id: user._id };
  }

  const a = await registerAndSignIn("integration-a");
  const b = await registerAndSignIn("integration-b");

  await t.test("unpin a message", async () => {
    const conversation = await Conversation.create({
      type: "direct",
      participants: [{ userId: a.id }, { userId: b.id }],
    });
    const message = await Message.create({
      conversationId: conversation._id,
      sender: { userId: a.id },
      content: "Pinned message",
    });
    conversation.pinnedMessages.push({
      messageId: message._id,
      pinnedBy: a.id,
    });
    await conversation.save();
    const path = `/conversations/${conversation.id}/messages/unpin`;
    const body = { messageId: message.id };

    await request("PATCH", path, 400, a.token);
    await request("PATCH", path, 200, a.token, body);
    const updated = await Conversation.findById(conversation.id).orFail();
    assert.equal(updated.pinnedMessages.length, 0);
    await request("PATCH", path, 404, a.token, body);
  });

  await t.test(
    "ten concurrent first GETs create a single Notification",
    async () => {
      // Signup creates a Notification. Remove it to exercise the GET creation path.
      await Notification.deleteOne({ ownerId: a.id });
      assert.equal(await Notification.countDocuments({ ownerId: a.id }), 0);
      const responses = await Promise.all(
        Array.from({ length: 10 }, () =>
          request("GET", "/notifications", 200, a.token),
        ),
      );
      const stored = await Notification.find({ ownerId: a.id });
      assert.equal(stored.length, 1);
      for (const response of responses) {
        assert.equal(response._id, stored[0].id);
        assert.equal(response.unReadCount, 0);
      }
    },
  );

  await t.test("read and delete activities with owner isolation", async () => {
    const notificationA = await Notification.findOne({
      ownerId: a.id,
    }).orFail();
    const notificationB = await Notification.findOne({
      ownerId: b.id,
    }).orFail();
    const [first, second, third, other] = await ActivityLog.create([
      ...Array.from({ length: 3 }, (_, index) => ({
        ownerId: a.id,
        notificationId: notificationA._id,
        type: "system",
        createdAt: new Date(`2026-01-0${index + 1}T00:00:00.000Z`),
      })),
      { ownerId: b.id, notificationId: notificationB._id, type: "system" },
    ]);
    await notificationA.updateOne({ unReadCount: 3 });
    await notificationB.updateOne({ unReadCount: 1 });

    const ordered = await request(
      "GET",
      `/activities/${notificationA.id}`,
      200,
      a.token,
    );
    assert.deepEqual(
      ordered.map((activity) => activity._id),
      [third.id, second.id, first.id],
    );

    const firstPath = `/activities/${first.id}`;
    await request("PATCH", `${firstPath}/read`, 401);
    await request("DELETE", firstPath, 401);
    await request("PATCH", "/activities/read-all", 401);
    await request("DELETE", "/activities", 401);
    await request("PATCH", "/activities/invalid/read", 400, a.token);
    await request("DELETE", "/activities/invalid", 400, a.token);
    await request("PATCH", `${firstPath}/read`, 404, b.token);
    await request("DELETE", firstPath, 404, b.token);
    assert.equal((await ActivityLog.findById(first.id).orFail()).isRead, false);

    async function checkCount(method, path, count) {
      const response = await request(method, path, 200, a.token);
      assert.equal(response.unReadCount, count);
      const stored = await Notification.findById(notificationA.id).orFail();
      assert.equal(stored.unReadCount, count);
    }

    await checkCount("PATCH", `${firstPath}/read`, 2);
    assert.equal((await ActivityLog.findById(first.id).orFail()).isRead, true);
    await checkCount("PATCH", `${firstPath}/read`, 2);
    await checkCount("DELETE", `/activities/${second.id}`, 1);
    assert.equal(await ActivityLog.findById(second.id), null);
    await checkCount("PATCH", "/activities/read-all", 0);
    assert.equal((await ActivityLog.findById(third.id).orFail()).isRead, true);
    await checkCount("DELETE", "/activities", 0);
    assert.equal(await ActivityLog.countDocuments({ ownerId: a.id }), 0);
    assert.equal((await ActivityLog.findById(other.id).orFail()).isRead, false);
    assert.equal(
      (await Notification.findById(notificationB.id).orFail()).unReadCount,
      1,
    );
  });

  await t.test(
    "only accept or cancel can remove a friend request",
    async () => {
      const pair = { fromUserId: a.id, toUserId: b.id };
      const friendship = {
        $or: [
          { userA: a.id, userB: b.id },
          { userA: b.id, userB: a.id },
        ],
      };

      for (let round = 1; round <= 40; round++) {
        const pending = await FriendRequest.create(pair);
        const [acceptStatus, cancelStatus] = await Promise.all([
          fetchApi("POST", `/friends/${pending.id}/accept`, b.token),
          fetchApi("DELETE", `/friends/requests/${pending.id}`, a.token),
        ]).then((responses) =>
          Promise.all(
            responses.map(async (response) => {
              await response.text();
              return response.status;
            }),
          ),
        );

        assert.deepEqual(
          [acceptStatus, cancelStatus].sort(),
          [200, 404],
          `round ${round}: accept=${acceptStatus}, cancel=${cancelStatus}`,
        );
        assert.equal(
          await Friend.countDocuments(friendship),
          acceptStatus === 200 ? 1 : 0,
          `round ${round}`,
        );
        assert.equal(
          await FriendRequest.countDocuments(pair),
          0,
          `round ${round}`,
        );
        await Friend.deleteMany(friendship);
      }
    },
  );
});
