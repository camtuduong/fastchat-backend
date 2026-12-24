import express from "express";

import {
  deleteActivity,
  deleteAllActivities,
  getAllActivityLogs,
  readActivity,
  readAllActivities,
} from "#controllers/activityLogController.js";

const router = express.Router();

router.get("/:notificationId", getAllActivityLogs);

router.patch("/read-all", readAllActivities);
router.patch("/:activityId/read", readActivity);
router.delete("/:activityId", deleteActivity);
router.delete("/", deleteAllActivities);

export default router;
