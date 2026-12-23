import mongoose from "mongoose";

import ActivityLog from "#models/ActivityLog.js";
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
      ...senderPipeline,
    ]);

    res.status(200).json(activityLogs);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};
