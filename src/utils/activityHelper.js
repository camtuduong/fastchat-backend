import ActivityLog from "#models/ActivityLog.js";
import Notification from "#models/Notification.js";

export const getOrCreateNotification = (ownerId) =>
  Notification.findOneAndUpdate(
    { ownerId },
    { $setOnInsert: { unReadCount: 0 } },
    { upsert: true, returnDocument: "after" },
  );

const MAX_UNREAD_COUNT_ATTEMPTS = 3;

export const syncUnreadCount = async (ownerId) => {
  const filter = { ownerId, isRead: { $ne: true } };
  let unReadCount = await ActivityLog.countDocuments(filter);

  for (let attempt = 0; attempt < MAX_UNREAD_COUNT_ATTEMPTS; attempt++) {
    const notification = await Notification.findOneAndUpdate(
      { ownerId },
      { $set: { unReadCount } },
      { upsert: true, returnDocument: "after" },
    );

    unReadCount = await ActivityLog.countDocuments(filter);
    if (unReadCount === notification.unReadCount) {
      return notification;
    }
  }

  throw new Error("Could not synchronize unread notification count");
};

export const updateNotificationAfterAddActivity = (notification) => {
  const prevCount = notification.unReadCount || 0;

  notification.unReadCount = prevCount + 1;
};

export const emitNotification = (io, userId, activity, notification) => {
  io.to(`user:${userId}`).emit("activity-logs", {
    activity,
    unReadCount: notification.unReadCount,
  });
};
