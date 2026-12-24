import mongoose from "mongoose";

const friendRequestPairLockSchema = new mongoose.Schema({
  _id: { type: String, required: true },
});

export default mongoose.model(
  "FriendRequestPairLock",
  friendRequestPairLockSchema,
);
