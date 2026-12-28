import mongoose from "mongoose";

import ActivityLog from "#models/ActivityLog.js";
import { syncUnreadCount } from "#utils/activityHelper.js";
import { senderPipeline } from "#utils/buildMessagePipeline.js";

export const getAllActivityLogs = async (req, res) => {
  try {
    const notificationId = req.params.notificationId;
    if (!mongoose.isObjectIdOrHexString(notificationId)) {
      return res.status(400).json({ message: "Invalid notificationId" });
    }

    const filter = {
      ownerId: req.user._id,
      notificationId: new mongoose.Types.ObjectId(notificationId),
    };

    const activityLogs = await ActivityLog.aggregate([
      {
        $match: filter,
      },
      { $sort: { createdAt: -1, _id: -1 } },
      ...senderPipeline,
    ]);

    res
      .status(200)
      .json(
        activityLogs.map((activity) =>
          activity.type === "received_friend_request" &&
          typeof activity.idToLink === "string"
            ? { ...activity, requestId: activity.idToLink }
            : activity,
        ),
      );
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

const mutateActivities =
  (mutate, message, single = false) =>
  async (req, res) => {
    const ownerId = req.user._id;
    const { activityId } = req.params;

    if (single && !mongoose.isObjectIdOrHexString(activityId)) {
      return res.status(400).json({ message: "Invalid activityId" });
    }

    try {
      const filter = single ? { ownerId, _id: activityId } : { ownerId };
      const result = await mutate(filter);
      if (single && !result) {
        return res.status(404).json({ message: "Activity not found" });
      }

      const { unReadCount } = await syncUnreadCount(ownerId);
      res.status(200).json({ message, unReadCount });
    } catch (error) {
      res.status(500).json({ message: error.message });
    }
  };

export const readAllActivities = mutateActivities(
  (filter) => ActivityLog.updateMany(filter, { $set: { isRead: true } }),
  "All activities marked as read",
);

export const readActivity = mutateActivities(
  (filter) => ActivityLog.findOneAndUpdate(filter, { $set: { isRead: true } }),
  "Activity marked as read",
  true,
);

export const deleteActivity = mutateActivities(
  (filter) => ActivityLog.findOneAndDelete(filter),
  "Activity deleted",
  true,
);

export const deleteAllActivities = mutateActivities(
  (filter) => ActivityLog.deleteMany(filter),
  "All activities deleted",
);
