import ActivityLog from "#models/ActivityLog.js";
import Notification from "#models/Notification.js";

export const getOrCreateNotification = (ownerId) =>
  Notification.findOneAndUpdate(
    { ownerId },
    { $setOnInsert: { unReadCount: 0 } },
    { upsert: true, returnDocument: "after" },
  );

export const syncUnreadCount = async (ownerId) => {
  const unReadCount = await ActivityLog.countDocuments({
    ownerId,
    isRead: { $ne: true },
  });

  return Notification.findOneAndUpdate(
    { ownerId },
    { $set: { unReadCount } },
    { upsert: true, returnDocument: "after" },
  );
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
