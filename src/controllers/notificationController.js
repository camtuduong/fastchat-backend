import { getOrCreateNotification } from "#utils/activityHelper.js";

export const getNotifications = async (req, res) => {
  try {
    const ownerId = req.user._id;
    const notifications = await getOrCreateNotification(ownerId);

    res.status(200).json(notifications);
  } catch (error) {
    res.status(500).json({ error: error.message });
    console.error(error);
  }
};
