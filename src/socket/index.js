import { Server } from "socket.io";

import { getUserConversationsForSocket } from "#controllers/conversationController.js";
import { socketMiddleware } from "#middlewares/socketMiddleware.js";

export const onlineUsers = new Map(); // {userId: socketId}

export const createSocketServer = (server, corsOptions) => {
  const io = new Server(server, {
    cors: corsOptions,
  });

  io.use(socketMiddleware);

  io.on("connection", async (socket) => {
    const user = socket.user;
    socket.join(`user:${user._id}`);
    console.log(`User ${user.username} online with Socket ID: ${socket.id}`);

    user.status = "online";
    user.lastActiveAt = new Date();

    await user.save();

    const userId = user._id.toString();

    if (!onlineUsers.has(userId)) {
      onlineUsers.set(userId, new Set());
    }

    onlineUsers.get(userId).add(socket.id);

    io.emit("online-users", Array.from(onlineUsers.keys()));

    const conversationIds = await getUserConversationsForSocket(user._id);

    // Join the user to their conversation rooms
    conversationIds.forEach((conversationId) => {
      socket.join(conversationId);
    });

    //typing
    socket.on("typing", ({ conversationId }) => {
      const userId = user._id.toString();
      const userDisplayName = user.displayName ?? user.username;

      socket.to(conversationId).volatile.emit("typing", {
        conversationId,
        userId,
        userDisplayName,
      });
    });

    //stopped typing
    socket.on("stopped-typing", ({ conversationId }) => {
      const userId = user._id.toString();
      const userDisplayName = user.displayName ?? user.username;

      socket.to(conversationId).emit("stopped-typing", {
        conversationId,
        userId,
        userDisplayName,
      });
    });

    socket.on("disconnect", async () => {
      console.log(`User ${user.username} offline with Socket ID: ${socket.id}`);

      const userId = user._id.toString();
      const socketIds = onlineUsers.get(userId);

      if (socketIds) {
        socketIds.delete(socket.id);

        if (socketIds.size === 0) {
          onlineUsers.delete(userId);
        }

        // Notify all conversation rooms the user was part of that they stopped typing
        socket.rooms.forEach((conversationId) => {
          io.to(conversationId).emit("stopped-typing", {
            conversationId,
            userId,
          });
        });
      }

      user.status = "offline";
      user.lastActiveAt = new Date();
      await user.save();

      io.emit("online-users", Array.from(onlineUsers.keys()));
    });

    conversationIds.forEach((conversationId) => {
      console.log(io.sockets.adapter.rooms.get(conversationId));
    });
  });
  return io;
};
