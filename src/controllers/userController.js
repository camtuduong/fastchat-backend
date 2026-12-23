import { uploadImageFromBuffer } from "#middlewares/uploadMiddleware.js";
import User from "#models/User.js";
import { escapeRegex } from "#utils/normalizeText.js";

export const getMe = async (req, res) => {
  try {
    return res.status(200).json({ user: req.user });
  } catch (error) {
    console.error(error);
    return res.status(500).json({ message: "Internal server error" });
  }
};

export const updateProfile = async (req, res) => {
  try {
    const { displayName, bio } = req.body ?? {};
    const user = req.user;

    if (displayName !== undefined) {
      const name = typeof displayName === "string" ? displayName.trim() : "";
      if (!name || name.length > 100) {
        return res.status(400).json({
          message: "Display name must be between 1 and 100 characters",
        });
      }
      user.displayName = name;
    }

    if (bio !== undefined) {
      if (typeof bio !== "string" || bio.length > 500) {
        return res.status(400).json({
          message: "Bio must be a string of at most 500 characters",
        });
      }
      user.bio = bio;
    }

    if (user.isModified()) {
      await user.save();
    }
    const profile = user.toObject();
    delete profile.hashPassword;
    return res.status(200).json({ user: profile });
  } catch (error) {
    console.error(error);
    return res.status(500).json({ message: "Internal server error" });
  }
};

export const uploadAvatar = async (req, res) => {
  try {
    const file = req.file;
    const userId = req.user._id;

    if (!file) {
      return res.status(400).json({ message: "No file uploaded" });
    }

    // Upload the image to Cloudinary
    const result = await uploadImageFromBuffer(file.buffer, {
      folder: "fastchat/avatars",
      resource_type: "image",
      transformation: [{ width: 200, height: 200, crop: "fill" }],
    });

    const updatedUser = await User.findByIdAndUpdate(
      userId,
      { avatarUrl: result.secure_url, avatarId: result.public_id },
      { new: true },
    ).select("avatarUrl");

    if (!updatedUser.avatarUrl) {
      return res.status(400).json({ message: "Avatar is null" });
    }

    return res.status(200).json({ avatarUrl: updatedUser.avatarUrl });
  } catch (error) {
    console.error(error);
    return res.status(500).json({ message: "Internal server error" });
  }
};

export const findUserBySearch = async (req, res) => {
  try {
    const search = escapeRegex(req.query.search);
    if (!search) {
      return res.status(200).json({ users: [] });
    }

    const users = await User.find({
      $or: [
        { email: { $regex: search, $options: "i" } },
        { displayNameNormalized: { $regex: search, $options: "i" } },
      ],
      _id: { $ne: req.user._id },
    }).select("username displayName avatarUrl");

    return res.status(200).json({ users });
  } catch (error) {
    console.error(error);
    return res.status(500).json({ message: "Internal server error" });
  }
};

export const getUserById = async (req, res) => {
  try {
    const userId = req.params.userId;
    const user = await User.findById(userId).select(
      "username displayName avatarUrl status lastActiveAt",
    );
    if (!user) {
      return res.status(404).json({ message: "User not found" });
    }
    return res.status(200).json({ user });
  } catch (error) {
    console.error(error);
    return res.status(500).json({ message: "Internal server error" });
  }
};
