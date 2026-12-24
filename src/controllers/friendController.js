import { setTimeout } from "node:timers/promises";

import mongoose from "mongoose";

import ActivityLog from "#models/ActivityLog.js";
import Friend from "#models/Friend.js";
import FriendRequest from "#models/FriendRequest.js";
import FriendRequestPairLock from "#models/FriendRequestPairLock.js";
import User from "#models/User.js";
import {
  emitNotification,
  getOrCreateNotification,
  syncUnreadCount,
} from "#utils/activityHelper.js";
import { getFriend } from "#utils/friendHelper.js";
import { escapeRegex } from "#utils/normalizeText.js";

const friendRequestActivityType = "received_friend_request";

const lockFriendRequestPair = async (firstId, secondId) => {
  const _id = [firstId, secondId]
    .map((id) => id.toString().toLowerCase())
    .sort()
    .join(":");
  const deadline = Date.now() + 5000;
  const { collection } = FriendRequestPairLock;

  // MongoDB's unique _id serializes operations across backend processes.
  while (true) {
    try {
      await collection.insertOne({ _id });
      return async () => {
        try {
          await collection.deleteOne({ _id });
        } catch (error) {
          console.error("Failed to release friend request pair lock", error);
        }
      };
    } catch (error) {
      if (error.code !== 11000 || Date.now() >= deadline) throw error;
      await setTimeout(25);
    }
  }
};

const createFriendRequestActivity = async (req, request) => {
  const { _id, fromUserId, toUserId: ownerId } = request;

  try {
    const notification = await getOrCreateNotification(ownerId);
    const requestId = _id.toString();
    const activity = await ActivityLog.create({
      notificationId: notification._id,
      ownerId,
      type: friendRequestActivityType,
      sender: { userId: fromUserId },
      idToLink: requestId,
    });
    const updatedNotification = await syncUnreadCount(ownerId).catch(
      (error) => {
        console.error(
          "Failed to sync friend request activity unread count",
          error,
        );
      },
    );
    if (!(await FriendRequest.exists({ _id }))) {
      await removeFriendRequestActivity(req, request);
      return;
    }
    if (!updatedNotification) return;

    emitNotification(
      req.app.get("io"),
      ownerId,
      { ...activity.toObject(), requestId },
      updatedNotification,
    );
  } catch (error) {
    console.error("Failed to create friend request activity", error);
  }
};

const removeFriendRequestActivity = async (req, request) => {
  const { _id, toUserId: ownerId } = request;

  try {
    await ActivityLog.deleteMany({
      ownerId,
      type: friendRequestActivityType,
      idToLink: _id.toString(),
    });
    const notification = await syncUnreadCount(ownerId);
    emitNotification(req.app.get("io"), ownerId, null, notification);
  } catch (error) {
    console.error("Failed to remove friend request activity", error);
  }
};

export const sendFriendRequest = async (req, res) => {
  try {
    const { toUserId, message } = req.body;
    const fromUserId = req.user._id;

    //validate dữ liệu
    const userExists = await User.findById(toUserId);

    if (!userExists) {
      return res.status(404).json({ message: "User not exist" });
    }

    if (fromUserId.toString() === toUserId.toString()) {
      return res
        .status(400)
        .json({ message: "You cannot send a friend request to yourself" });
    }

    let userA = fromUserId.toString();
    let userB = toUserId.toString();

    //đảm bảo userA luôn có id nhỏ hơn userB để tránh trùng lặp
    if (userA > userB) {
      [userA, userB] = [userB, userA];
    }

    const unlock = await lockFriendRequestPair(userA, userB);
    try {
      //kiểm tra đã là bạn bè chưa
      const [alreadyFriends, existingRequest] = await Promise.all([
        Friend.findOne({ userA, userB }),
        FriendRequest.findOne({
          $or: [
            { fromUserId: fromUserId, toUserId: toUserId },
            { fromUserId: toUserId, toUserId: fromUserId },
          ],
        }),
      ]);

      if (alreadyFriends) {
        return res.status(400).json({ message: "You are already friends" });
      }

      if (existingRequest) {
        return res
          .status(400)
          .json({ message: "A friend request already exists between you two" });
      }

      //tạo yêu cầu kết bạn
      const request = await FriendRequest.create({
        fromUserId: fromUserId,
        toUserId: toUserId,
        message,
      });
      await createFriendRequestActivity(req, request);
      return res
        .status(201)
        .json({ message: "Friend request sent successfully", request });
    } finally {
      await unlock();
    }
  } catch (error) {
    console.error(error);
    return res.status(500).json({ message: "Internal server error" });
  }
};

export const acceptFriendRequest = async (req, res) => {
  try {
    const { requestId } = req.params;
    const userId = req.user._id;

    //tìm yêu cầu kết bạn
    const request = await FriendRequest.findById(requestId);

    if (!request) {
      return res.status(404).json({ message: "Friend request not found" });
    }

    if (request.toUserId.toString() !== userId.toString()) {
      return res
        .status(403)
        .json({ message: "You are not authorized to accept this request" });
    }

    const unlock = await lockFriendRequestPair(
      request.fromUserId,
      request.toUserId,
    );
    let deletedRequest;
    try {
      deletedRequest = await FriendRequest.findOneAndDelete(
        { _id: requestId, toUserId: userId },
        { lean: true },
      );
      if (!deletedRequest) {
        return res.status(404).json({ message: "Friend request not found" });
      }

      try {
        await Friend.create({
          userA: deletedRequest.fromUserId,
          userB: deletedRequest.toUserId,
        });
      } catch (error) {
        try {
          await FriendRequest.collection.insertOne(deletedRequest);
        } catch (restoreError) {
          console.error("Failed to restore friend request", restoreError);
        }
        throw error;
      }
    } finally {
      await unlock();
    }

    await removeFriendRequestActivity(req, deletedRequest);

    //lấy thông tin người gửi để trả về
    const fromUser = await User.findById(deletedRequest.fromUserId).select(
      "_id displayName avatarUrl",
    );
    return res.status(200).json({
      message: "Friend request accepted successfully",
      newFriend: {
        _id: fromUser?._id,
        displayName: fromUser?.displayName,
        avatarUrl: fromUser?.avatarUrl,
      },
    });
  } catch (error) {
    console.error(error);
    return res.status(500).json({ message: "Internal server error" });
  }
};

export const declineFriendRequest = async (req, res) => {
  try {
    const { requestId } = req.params;
    const userId = req.user._id;

    //tìm yêu cầu kết bạn
    const request = await FriendRequest.findById(requestId);
    if (!request) {
      return res.status(404).json({ message: "Friend request not found" });
    }

    //chỉ người nhận mới có quyền từ chối
    if (request.toUserId.toString() !== userId.toString()) {
      return res
        .status(403)
        .json({ message: "You are not authorized to decline this request" });
    }
    //xóa yêu cầu kết bạn
    await FriendRequest.findByIdAndDelete(requestId);
    await removeFriendRequestActivity(req, request);
    return res.status(200).json({ message: "Friend request declined" });
  } catch (error) {
    console.error(error);
    return res.status(500).json({ message: "Internal server error" });
  }
};

export const cancelFriendRequest = async (req, res) => {
  try {
    const { requestId } = req.params;
    const fromUserId = req.user._id;

    if (!mongoose.isObjectIdOrHexString(requestId)) {
      return res.status(400).json({ message: "Invalid friend request ID" });
    }

    const request = await FriendRequest.findById(requestId);
    if (!request) {
      return res.status(404).json({ message: "Friend request not found" });
    }

    if (request.fromUserId.toString() !== fromUserId.toString()) {
      return res
        .status(403)
        .json({ message: "You are not authorized to cancel this request" });
    }

    const { deletedCount } = await FriendRequest.deleteOne({
      _id: requestId,
      fromUserId,
    });
    if (!deletedCount) {
      return res.status(404).json({ message: "Friend request not found" });
    }

    await removeFriendRequestActivity(req, request);
    return res.status(200).json({ message: "Friend request canceled" });
  } catch (error) {
    console.error(error);
    return res.status(500).json({ message: "Internal server error" });
  }
};

/*
  ===========Lấy danh sách bạn bè===========
  - kiểm tra xem có query displayName không, nếu có thì lọc danh sách bạn bè theo tên hiển thị
  - trả về danh sách bạn bè
 */
export const getAllFriends = async (req, res) => {
  try {
    const userId = req.user._id;
    const search = escapeRegex(req.query.search);

    //tìm tất cả mối quan hệ với UserId
    const friendships = await Friend.find({
      $or: [{ userA: userId }, { userB: userId }],
    })
      .populate("userA", "_id displayName avatarUrl username")
      .populate("userB", "_id displayName avatarUrl username")
      .lean();

    if (!friendships.length) {
      return res
        .status(200)
        .json({ message: "No friends available", friends: [] });
    }

    //trả danh sách bạn bè
    const friends = friendships.map((friendship) => {
      return getFriend(friendship.userA, friendship.userB, userId);
    });

    let friendListAfterSearch;
    if (search) {
      friendListAfterSearch = friends.filter((friend) => {
        return friend.displayName.toLowerCase().includes(search.toLowerCase());
      });
    }

    return res
      .status(200)
      .json({ friends: search ? friendListAfterSearch : friends });
  } catch (error) {
    console.error(error);
    return res.status(500).json({ message: "Internal server error" });
  }
};

export const getFriendRequests = async (req, res) => {
  try {
    //tìm tất cả yêu cầu kết bạn gửi đến UserId
    const received = await FriendRequest.find({ toUserId: req.user._id })
      .populate("fromUserId", "_id displayName avatarUrl")
      .lean()
      .select("-toUserId -__v");

    //tìm tất cả yêu cầu kết bạn mà UserId đã gửi
    const sent = await FriendRequest.find({ fromUserId: req.user._id })
      .populate("toUserId", "_id displayName avatarUrl")
      .lean()
      .select("-fromUserId -__v");

    return res.status(200).json({ received, sent });
  } catch (error) {
    console.error(error);
    return res.status(500).json({ message: "Internal server error" });
  }
};

export const listSuggestedUsers = async (req, res) => {
  try {
    const search = escapeRegex(req.query.search);

    const friendships = await Friend.find({
      $or: [{ userA: req.user._id }, { userB: req.user._id }],
    })
      .populate("userA", "_id displayName avatarUrl username")
      .populate("userB", "_id displayName avatarUrl username")
      .lean();

    const friendIds = friendships.flatMap((friendship) => [
      friendship.userA._id.toString(),
      friendship.userB._id.toString(),
    ]);

    const listRequest = await FriendRequest.find({
      $or: [{ fromUserId: req.user._id }, { toUserId: req.user._id }],
    })
      .select("fromUserId toUserId")
      .lean();

    const listSuggestedUsers = await User.find({
      _id: { $nin: friendIds, $ne: req.user._id.toString() },
      $or: [
        { displayNameNormalized: { $regex: search, $options: "i" } },
        { email: { $regex: search, $options: "i" } },
      ],
    })
      .select("_id displayName avatarUrl email")
      .lean();

    const listUser = [
      ...listSuggestedUsers.map((user) => {
        const userId = user._id.toString();
        const received = listRequest.find(
          (request) => request.fromUserId.toString() === userId,
        );
        const sent = listRequest.find(
          (request) => request.toUserId.toString() === userId,
        );
        const request = received ?? sent;

        return {
          _id: user._id,
          displayName: user.displayName,
          avatarUrl: user.avatarUrl,
          email: user.email,
          friendship_status: received ? "received" : sent ? "sent" : "none",
          ...(request && { requestId: request._id.toString() }),
        };
      }),
      ...friendships.flatMap((friendship) => {
        const otherUser =
          friendship.userA._id.toString() === req.user._id.toString()
            ? friendship.userB
            : friendship.userA;
        return [
          {
            _id: otherUser._id,
            displayName: otherUser.displayName,
            avatarUrl: otherUser.avatarUrl,
            email: otherUser.email,
            friendship_status: "friend",
          },
        ];
      }),
    ];

    return res.status(200).json({ users: listUser });
  } catch (error) {
    console.error(error);
    return res.status(500).json({ message: "Internal server error" });
  }
};
