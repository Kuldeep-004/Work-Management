import express from "express";
import bcrypt from "bcryptjs";
import User from "../models/User.js";
import { protect } from "../middleware/authMiddleware.js";
import jwt from "jsonwebtoken";
import Team from "../models/Team.js";
import { uploadMiddleware } from "../middleware/uploadMiddleware.js";
import { uploadImage, deleteFile } from "../utils/cloudinary.js";
import fs from "fs";
import { promisify } from "util";
import UserTabState from "../models/UserTabState.js";
import ActivityLogger from "../utils/activityLogger.js";

const unlinkAsync = promisify(fs.unlink);
const router = express.Router();

// Add this check at the start of all tabstate and user-tab-state routes:
function validateTabKey(tabKey) {
  // List of valid tabKeys (add all real page keys here)
  const validTabKeys = [
    "adminDashboard",
    "fullDashboard",
    "receivedTasks",
    "assignedTasks",
    "billedTasks",
    "unbilledTasks",
    "costManagement",
    "costManagementBilled",
    "costManagementUnbilled",
    "costManagementCompletedBilled",
    "costManagementCompletedUnbilled",
    // add more as needed
  ];
  if (!validTabKeys.includes(tabKey)) {
    throw new Error("Invalid tabKey");
  }
}

// A stored tab must at least be an object with a stable id
function isUsableTab(tab) {
  return (
    tab &&
    typeof tab === "object" &&
    !Array.isArray(tab) &&
    tab.id !== undefined &&
    tab.id !== null
  );
}

// Older builds of the tabstate PATCH routes could create partial tab objects
// such as { id } or { id, columnOrder }. Those crash the Tasks page while it
// migrates saved tabs, which then falls back to a single default tab. Fill the
// required collections in so a damaged tab can never break the page.
function normalizeTabShape(tab) {
  if (!isUsableTab(tab)) return tab;
  const safe = { ...tab };
  if (!Array.isArray(safe.visibleColumns)) safe.visibleColumns = [];
  if (!Array.isArray(safe.columnOrder)) safe.columnOrder = [];
  if (!Array.isArray(safe.filters)) safe.filters = [];
  if (
    !safe.columnWidths ||
    typeof safe.columnWidths !== "object" ||
    Array.isArray(safe.columnWidths)
  ) {
    safe.columnWidths = {};
  }
  return safe;
}

function normalizeStateTabs(state) {
  if (!state || typeof state !== "object" || !Array.isArray(state.tabs)) {
    return state;
  }
  return { ...state, tabs: state.tabs.map(normalizeTabShape) };
}

// Get all users
router.get("/", protect, async (req, res) => {
  try {
    // Check if user is Admin
    const adminUser = await User.findById(req.user.id);
    if (adminUser.role !== "Admin") {
      return res.status(403).json({ message: "Not authorized as Admin" });
    }

    const { status, includeRejected } = req.query;
    let query = {};

    // If status is explicitly provided, use it
    if (status) {
      query.status = status;
    }
    // Otherwise, exclude rejected, pending, and deleted users by default
    else if (includeRejected !== "true") {
      query.status = "approved";
    } else {
      // Even with includeRejected, never show deleted users
      query.status = { $ne: "deleted" };
    }
    // Always filter only verified users unless explicitly overridden
    if (typeof query.isEmailVerified === "undefined") {
      query.isEmailVerified = true;
    }

    const users = await User.find(query).select("-password");
    res.json(users);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// Get user profile
router.get("/profile", protect, async (req, res) => {
  try {
    const user = await User.findById(req.user.id).select("-password");
    res.json(user);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// Update user profile
router.put("/profile", protect, uploadMiddleware, async (req, res) => {
  try {
    const { firstName, lastName, email, newPassword } = req.body;
    const user = await User.findById(req.user.id);

    if (!user) {
      return res.status(404).json({ message: "User not found" });
    }

    // Update basic info
    if (firstName) user.firstName = firstName;
    if (lastName) user.lastName = lastName;
    if (email) user.email = email;

    // Handle profile picture upload
    if (req.file) {
      try {
        // Delete old photo if exists
        if (user.photo && user.photo.public_id) {
          await deleteFile(user.photo.public_id);
        }
        // Upload new image to pCloud
        const result = await uploadImage(req.file.path);
        user.photo = {
          public_id: result.public_id,
          url: result.url,
        };
        try {
          await unlinkAsync(req.file.path);
        } catch (unlinkError) {}
      } catch (error) {
        if (req.file && req.file.path) {
          try {
            await unlinkAsync(req.file.path);
          } catch (e) {}
        }
        return res.status(500).json({
          message: error.message || "Error uploading image to pCloud",
        });
      }
    }

    // Update password if provided
    if (newPassword) {
      user.password = newPassword;
    }

    await user.save();

    // Create new token
    const token = jwt.sign(
      { id: user._id },
      process.env.JWT_SECRET || "default_jwt_secret",
      { expiresIn: "30d" },
    );

    res.json({
      _id: user._id,
      firstName: user.firstName,
      lastName: user.lastName,
      email: user.email,
      team: user.team,
      photo: user.photo,
      role: user.role,
      token,
    });
  } catch (error) {
    res
      .status(500)
      .json({ message: error.message || "Error updating profile" });
  }
});

// Assign user to team (Admin only)
router.put("/:userId/team", protect, async (req, res) => {
  try {
    const { teamId } = req.body;
    const user = await User.findById(req.params.userId);

    if (!user) {
      return res.status(404).json({ message: "User not found" });
    }

    // Check if user is Admin
    const adminUser = await User.findById(req.user.id);
    if (adminUser.role !== "Admin") {
      return res.status(403).json({ message: "Not authorized as Admin" });
    }

    user.team = teamId;
    await user.save();

    res.json({
      _id: user._id,
      firstName: user.firstName,
      lastName: user.lastName,
      email: user.email,
      team: user.team,
    });
  } catch (error) {
    res.status(500).json({ message: "Error assigning team" });
  }
});

// Get pending approval requests (Admin only)
router.get("/pending-approvals", protect, async (req, res) => {
  try {
    // Check if user is Admin
    const adminUser = await User.findById(req.user.id);
    if (adminUser.role !== "Admin") {
      return res.status(403).json({ message: "Not authorized as Admin" });
    }

    const pendingUsers = await User.find({
      status: "pending",
      isEmailVerified: true,
    }).select("-password");

    res.json(pendingUsers);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// Approve or reject user (Admin only)
router.put("/:userId/approval", protect, async (req, res) => {
  try {
    const { status, role, team } = req.body;

    // Check if user is Admin
    const adminUser = await User.findById(req.user.id);
    if (adminUser.role !== "Admin") {
      return res.status(403).json({ message: "Not authorized as Admin" });
    }

    const user = await User.findById(req.params.userId);
    if (!user) {
      return res.status(404).json({ message: "User not found" });
    }

    if (status === "rejected") {
      user.status = "rejected";
      await user.save();
      return res.status(200).json({ message: "User rejected successfully" });
    }

    // For approval, require both role and team
    if (status === "approved") {
      if (!role) {
        return res
          .status(400)
          .json({ message: "Role is required for approval" });
      }

      // Validate role
      if (!["Fresher", "Senior", "Team Head"].includes(role)) {
        // swapped
        return res.status(400).json({ message: "Invalid role" });
      }

      // For Senior role, set team to null
      if (role === "Senior") {
        // swapped
        user.team = null;
      } else {
        // For non-Senior roles, require team
        if (!team) {
          return res
            .status(400)
            .json({ message: "Team is required for non-Senior roles" });
        }

        // Validate team
        const teamExists = await Team.findById(team);
        if (!teamExists) {
          return res.status(400).json({ message: "Invalid team" });
        }
        user.team = team;
      }

      user.role = role;
    }

    // If status is set to pending, clear team and role
    if (status === "pending") {
      user.role = null;
      user.team = null;
    }

    user.status = status;
    await user.save();

    // Log user approval/rejection activity
    if (status === "approved") {
      await ActivityLogger.logUserActivity(
        req.user.id,
        "user_approved",
        user._id,
        `Approved user ${user.firstName} ${user.lastName} (${user.email}) with role ${role}`,
        { status: "pending" },
        { status: "approved", role, team },
        req,
        {
          userEmail: user.email,
          assignedRole: role,
          assignedTeam: team,
        },
      );
    } else if (status === "rejected") {
      await ActivityLogger.logUserActivity(
        req.user.id,
        "user_rejected",
        user._id,
        `Rejected user ${user.firstName} ${user.lastName} (${user.email})`,
        { status: "pending" },
        { status: "rejected" },
        req,
        {
          userEmail: user.email,
        },
      );
    }

    res.status(200).json({ message: `User ${status} successfully` });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// Get blocked users (Admin only)
router.get("/blocked", protect, async (req, res) => {
  try {
    // Check if user is Admin
    const adminUser = await User.findById(req.user.id);
    if (adminUser.role !== "Admin") {
      return res.status(403).json({ message: "Not authorized as Admin" });
    }

    const blockedUsers = await User.find({
      status: "rejected",
      isEmailVerified: true,
    }).select("-password");

    res.json(blockedUsers);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// Unblock user (Admin only)
router.put("/:userId/unblock", protect, async (req, res) => {
  try {
    // Check if user is Admin
    const adminUser = await User.findById(req.user.id);
    if (adminUser.role !== "Admin") {
      return res.status(403).json({ message: "Not authorized as Admin" });
    }

    const user = await User.findById(req.params.userId);
    if (!user) {
      return res.status(404).json({ message: "User not found" });
    }

    user.status = "pending";
    await user.save();

    res.json({ message: "User unblocked successfully" });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// Delete user (Admin only) - Soft delete by setting status to 'deleted'
router.delete("/:userId", protect, async (req, res) => {
  try {
    // Check if user is Admin
    const adminUser = await User.findById(req.user.id);
    if (adminUser.role !== "Admin") {
      return res.status(403).json({ message: "Not authorized as Admin" });
    }

    const user = await User.findById(req.params.userId);
    if (!user) {
      return res.status(404).json({ message: "User not found" });
    }

    // Prevent deleting admin users
    if (user.role === "Admin") {
      return res.status(400).json({ message: "Cannot delete admin users" });
    }

    // Soft delete: set status to 'deleted' instead of removing from database
    user.status = "deleted";
    await user.save();

    // Log the deletion
    await ActivityLogger.logUserActivity(
      req.user.id,
      "user_deleted",
      user._id,
      `Soft deleted user ${user.firstName} ${user.lastName} (${user.email})`,
      { status: user.status },
      { status: "deleted" },
      req,
      { userEmail: user.email },
    );

    res.json({ message: "User deleted successfully" });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// Update user role or team (Admin only, partial update)
router.patch("/:userId/update-fields", protect, async (req, res) => {
  try {
    // Check if user is Admin
    const adminUser = await User.findById(req.user.id);
    if (adminUser.role !== "Admin") {
      return res.status(403).json({ message: "Not authorized as Admin" });
    }

    const user = await User.findById(req.params.userId);
    if (!user) {
      return res.status(404).json({ message: "User not found" });
    }

    const { role, team, role2, timesheetView } = req.body;
    let updatedFields = {};

    if (role) {
      updatedFields.role = role;
      // If role is Senior, remove team
      if (role === "Senior") {
        // swapped
        updatedFields.team = null;
      }
      // If role is Admin or Team Head, set requiresTaskApproval to false
      if (role === "Admin" || role === "Team Head") {
        updatedFields.requiresTaskApproval = false;
      }
    }

    // Handle team update
    if (team !== undefined) {
      // No restriction for Team Head or Senior
      updatedFields.team = team;
    }

    // Handle role2 update
    if (role2 !== undefined) {
      if (Array.isArray(role2)) {
        updatedFields.role2 = role2;
      } else if (typeof role2 === "string") {
        updatedFields.role2 = [role2];
      }
    }

    // Handle timesheetView update
    if (timesheetView !== undefined) {
      if (["default", "team"].includes(timesheetView)) {
        updatedFields.timesheetView = timesheetView;
      }
    }

    // Handle userAccessLevel update
    if (req.body.userAccessLevel !== undefined) {
      if (["Team Only", "All Users"].includes(req.body.userAccessLevel)) {
        updatedFields.userAccessLevel = req.body.userAccessLevel;
      }
    }

    // Handle costAccess update
    if (req.body.costAccess !== undefined) {
      updatedFields.costAccess =
        req.body.costAccess === true || req.body.costAccess === "true";
    }

    // Handle requiresTaskApproval update
    if (req.body.requiresTaskApproval !== undefined) {
      updatedFields.requiresTaskApproval = Boolean(
        req.body.requiresTaskApproval,
      );
    }

    // Update user with new fields
    const updatedUser = await User.findByIdAndUpdate(
      req.params.userId,
      { $set: updatedFields },
      { new: true },
    ).select("-password");

    if (!updatedUser) {
      return res.status(404).json({ message: "User not found after update" });
    }

    res.json(updatedUser);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// Admin: Get all users (except self) with hourly rates (exclude deleted users)
router.get("/hourly-rates", protect, async (req, res) => {
  try {
    const adminUser = await User.findById(req.user.id);
    if (adminUser.role !== "Admin") {
      return res.status(403).json({ message: "Not authorized as Admin" });
    }
    // Exclude blocked, pending, and deleted users (only approved users)
    const users = await User.find({ status: "approved" }).select(
      "firstName lastName email role hourlyRate status",
    );
    res.json(users);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// Admin: Set hourly rate for a user
router.put("/:userId/hourly-rate", protect, async (req, res) => {
  try {
    const adminUser = await User.findById(req.user.id);
    if (adminUser.role !== "Admin") {
      return res.status(403).json({ message: "Not authorized as Admin" });
    }
    let { hourlyRate } = req.body;
    hourlyRate = Number(hourlyRate);
    if (isNaN(hourlyRate) || hourlyRate < 0) {
      return res.status(400).json({ message: "Invalid hourly rate" });
    }
    const user = await User.findById(req.params.userId);
    if (!user) {
      return res.status(404).json({ message: "User not found" });
    }
    user.hourlyRate = hourlyRate;
    await user.save();
    res.json({
      message: "Hourly rate updated",
      userId: user._id,
      hourlyRate: user.hourlyRate,
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// Get all users except the current user (exclude deleted users)
router.get("/except-me", protect, async (req, res) => {
  try {
    const users = await User.find({
      _id: { $ne: req.user._id },
      isEmailVerified: true,
      status: "approved",
    }).select("-password");
    res.json(users);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// Get users for task assignment based on userAccessLevel (team-filtered)
router.get("/for-task-assignment", protect, async (req, res) => {
  try {
    const currentUser = await User.findById(req.user._id);

    if (!currentUser) {
      return res.status(404).json({ message: "User not found" });
    }

    // Default to "Team Only" if userAccessLevel is not set (for existing users)
    const accessLevel = currentUser.userAccessLevel || "Team Only";

    let query = {
      isEmailVerified: true,
      status: "approved",
    };

    if (accessLevel === "Team Only") {
      if (currentUser.team) {
        query.team = currentUser.team;
      } else {
        query._id = req.user._id;
      }
    }

    const users = await User.find(query).select("-password");
    res.json(users);
  } catch (error) {
    console.error("Error in for-task-assignment:", error);
    res.status(500).json({ message: error.message });
  }
});

// Get Team Heads from every team, used to extend the Guides dropdown.
// Guides are intentionally NOT limited to the current user's team: a team
// member may need another team's Team Head to guide their task.
router.get("/for-guides", protect, async (req, res) => {
  try {
    const teamHeads = await User.find({
      role: "Team Head",
      isEmailVerified: true,
      status: "approved",
      _id: { $ne: req.user._id },
    }).select("_id firstName lastName email role team photo");

    res.json(teamHeads);
  } catch (error) {
    console.error("Error in for-guides:", error);
    res.status(500).json({ message: error.message });
  }
});

// Get per-user, per-tab state
router.get("/user-tab-state/:tabKey", protect, async (req, res) => {
  try {
    const { tabKey } = req.params;
    validateTabKey(tabKey);
    const stateDoc = await UserTabState.findOne({ user: req.user._id, tabKey });
    res.json(normalizeStateTabs(stateDoc ? stateDoc.state : {}));
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// Set per-user, per-tab state
router.post("/user-tab-state/:tabKey", protect, async (req, res) => {
  try {
    const { tabKey } = req.params;
    validateTabKey(tabKey);
    const { state } = req.body;
    if (!state || typeof state !== "object" || Array.isArray(state)) {
      return res.status(400).json({ message: "State must be an object" });
    }

    // Get the state we already have for this user/tabKey
    const existing = await UserTabState.findOne({ user: req.user._id, tabKey });
    const existingState =
      existing && existing.state && typeof existing.state === "object"
        ? existing.state
        : {};
    const existingTabs = Array.isArray(existingState.tabs)
      ? existingState.tabs.filter(isUsableTab)
      : [];

    // Keep top-level fields the client did not send (rowOrder, columns, ...)
    const nextState = { ...existingState, ...state };

    // ---------------------------------------------------------------------
    // Tabs are ADDITIVE on this route. A tab is only ever removed by
    // DELETE /tabstate/deleteTab, which the UI calls when the user explicitly
    // closes a tab. This makes it impossible for this route to wipe tabs:
    //
    //  - the frontend falls back to one freshly created default tab whenever
    //    it cannot load the saved state (network error, server restart,
    //    timeout, cold start, old build, ...)
    //  - a second browser window / phone can still hold a stale (shorter)
    //    tab list and autosave it
    //  - partial writes (only rowOrder / only columns) carry no tabs at all
    //
    // All of these used to replace the whole array and silently delete tabs.
    // Now any tab that is missing from the payload is kept, and tabs sent by
    // the client are updated in place.
    // ---------------------------------------------------------------------
    const incomingTabs = Array.isArray(state.tabs)
      ? state.tabs.filter(isUsableTab)
      : null;

    // ---------------------------------------------------------------------
    // Bulk-delete tripwire. The UI can only close ONE tab at a time, so any
    // payload that drops more than one stored tab is a bug (failed load,
    // stale second window, broken build, ...). Reject the whole write instead
    // of guessing. Tabs are only removed by DELETE /tabstate/deleteTab, one
    // tab per request.
    // ---------------------------------------------------------------------
    if (incomingTabs && existingTabs.length > 0) {
      const incomingTabIds = new Set(incomingTabs.map((tab) => String(tab.id)));
      const removedTabIds = existingTabs
        .filter((tab) => !incomingTabIds.has(String(tab.id)))
        .map((tab) => String(tab.id));

      if (removedTabIds.length > 1) {
        console.warn(
          `Refused tab-state write for user ${req.user._id} (${tabKey}): ` +
            `it would delete ${removedTabIds.length} tabs ` +
            `(${removedTabIds.join(", ")}). Only one tab can be closed at a time.`,
        );
        return res.status(409).json({
          message: "Refusing to delete more than one tab in a single request",
          removedTabIds,
        });
      }
    }

    if (incomingTabs === null) {
      // Partial state (no tabs field): never touch the stored tabs
      if (existingTabs.length > 0) {
        nextState.tabs = existingTabs;
      } else if (state.tabs !== undefined) {
        // tabs was sent but is not an array - drop it, never store garbage
        delete nextState.tabs;
      }
    } else {
      // The "load failed -> single default tab" fallback always sends exactly
      // one tab whose id was never stored. Recognise it and ignore it, so the
      // real tabs are not only kept but no junk tab is added either.
      let tabsToApply = incomingTabs;
      if (incomingTabs.length === 1 && existingTabs.length > 0) {
        const onlyId = String(incomingTabs[0].id);
        const isKnown = existingTabs.some((tab) => String(tab.id) === onlyId);
        if (!isKnown) {
          console.warn(
            `Ignored fallback tab-state write for user ${req.user._id} (${tabKey}): single unknown tab "${onlyId}"`,
          );
          tabsToApply = [];
        }
      }

      // Incoming wins for tab content, duplicates are ignored
      const seenTabIds = new Set();
      const mergedTabs = [];
      tabsToApply.forEach((tab) => {
        const id = String(tab.id);
        if (seenTabIds.has(id)) return;
        seenTabIds.add(id);
        mergedTabs.push(tab);
      });

      const existingTabsMap = new Map();
      existingTabs.forEach((tab) => existingTabsMap.set(String(tab.id), tab));

      nextState.tabs = mergedTabs.map((tab) => {
        const existingTab = existingTabsMap.get(String(tab.id));
        if (!existingTab) return tab;
        // Preserve taskOrder/groupOrder, which are written by other routes
        return {
          ...tab,
          taskOrder: existingTab.taskOrder || tab.taskOrder,
          groupOrder: existingTab.groupOrder || tab.groupOrder,
        };
      });

      // Tabs the client did not know about are kept, never dropped
      existingTabs.forEach((tab) => {
        const id = String(tab.id);
        if (seenTabIds.has(id)) return;
        seenTabIds.add(id);
        nextState.tabs.push(tab);
      });

      if (nextState.tabs.length === 0) {
        return res
          .status(400)
          .json({ message: "State must contain at least one valid tab" });
      }
    }

    // Keep activeTabId pointing at a tab that actually exists
    if (Array.isArray(nextState.tabs) && nextState.tabs.length > 0) {
      nextState.tabs = nextState.tabs.map(normalizeTabShape);
      const findTab = (id) =>
        nextState.tabs.find((tab) => String(tab.id) === String(id));

      const incomingActive =
        state.activeTabId !== undefined ? findTab(state.activeTabId) : null;
      const storedActive =
        existingState.activeTabId !== undefined
          ? findTab(existingState.activeTabId)
          : null;

      nextState.activeTabId = (
        incomingActive ||
        storedActive ||
        nextState.tabs[0]
      ).id;
    }

    const updated = await UserTabState.findOneAndUpdate(
      { user: req.user._id, tabKey },
      { state: nextState },
      { upsert: true, new: true, setDefaultsOnInsert: true },
    );
    res.json(updated.state);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// PATCH: Update task order for a tab (flat array, not per-group)
router.patch("/tabstate/taskOrder", protect, async (req, res) => {
  try {
    const { tabKey, order, tabId, groupOrder } = req.body;
    validateTabKey(tabKey);
    if (!tabKey || !Array.isArray(order)) {
      return res
        .status(400)
        .json({ message: "tabKey and order array are required" });
    }
    const userId = req.user.id;
    let userTabState = await UserTabState.findOne({ user: userId, tabKey });
    if (!userTabState) {
      return res.status(400).json({
        message: "Tab state must be initialized before updating taskOrder.",
      });
    }
    if (!userTabState.state) userTabState.state = {};

    // Ensure tabs array exists for all tab types now
    if (!Array.isArray(userTabState.state.tabs)) {
      userTabState.state.tabs = [];
    }

    // Find the tab. Never create a partial tab object here: a tab that only
    // has { id } crashes the Tasks page migration on load and used to lead to
    // the whole tab list being reset to a single default tab.
    let tabObj;
    if (tabId) {
      tabObj = userTabState.state.tabs.find(
        (t) => String(t.id) === String(tabId),
      );
      if (!tabObj) {
        return res.status(404).json({ message: "Tab not found" });
      }
    } else if (userTabState.state.tabs.length > 0) {
      tabObj = userTabState.state.tabs[0];
    } else {
      return res.status(400).json({ message: "tabId is required" });
    }

    // Store taskOrder and groupOrder in the tab object
    tabObj.taskOrder = order;
    if (groupOrder && Array.isArray(groupOrder)) {
      tabObj.groupOrder = groupOrder;
    }
    userTabState.markModified("state.tabs");
    await userTabState.save();
    res.json({ success: true, state: userTabState.state });
  } catch (err) {
    res
      .status(500)
      .json({ message: err.message || "Failed to update task order" });
  }
});

// PATCH: Update column order for a tab
router.patch("/tabstate/columnOrder", protect, async (req, res) => {
  try {
    const { tabKey, columnOrder, tabId } = req.body;
    validateTabKey(tabKey);
    if (!tabKey || !Array.isArray(columnOrder) || !tabId) {
      return res
        .status(400)
        .json({ message: "tabKey, tabId, and columnOrder array are required" });
    }
    const userId = req.user.id;
    let userTabState = await UserTabState.findOne({ user: userId, tabKey });
    if (!userTabState) {
      // Create new tab state if it doesn't exist
      userTabState = new UserTabState({
        user: userId,
        tabKey,
        state: {},
      });
    }
    if (!userTabState.state) userTabState.state = {};
    if (tabKey === "billedTasks" || tabKey === "unbilledTasks") {
      userTabState.state.columnOrder = columnOrder;
      // Never drop tabs here. This route is not a deletion endpoint, so a
      // legacy tabs array (if any) is left untouched.
      userTabState.markModified("state.columnOrder");
    } else {
      // Initialize state if it doesn't exist
      if (!userTabState.state.tabs) userTabState.state.tabs = [];
      // Find the tab. Do not create a partial tab object when it is missing:
      // a tab that only has { id, columnOrder } breaks the UI on load.
      const tabIndex = userTabState.state.tabs.findIndex(
        (t) => String(t.id) === String(tabId),
      );
      if (tabIndex === -1) {
        return res.status(404).json({ message: "Tab not found" });
      }
      userTabState.state.tabs[tabIndex].columnOrder = columnOrder;
    }
    await userTabState.save();
    res.json({ success: true, columnOrder });
  } catch (err) {
    console.error("Error updating column order:", err);
    res
      .status(500)
      .json({ message: err.message || "Failed to update column order" });
  }
});

// GET: Get column order for a tab
router.get("/tabstate/columnOrder", protect, async (req, res) => {
  try {
    const { tabKey, tabId } = req.query;
    if (!tabKey) return res.status(400).json({ message: "tabKey is required" });
    validateTabKey(tabKey);
    const userId = req.user.id;
    const userTabState = await UserTabState.findOne({ user: userId, tabKey });
    let columnOrder = null;
    if (
      userTabState?.state?.tabs &&
      Array.isArray(userTabState.state.tabs) &&
      userTabState.state.tabs.length > 0
    ) {
      let tabObj;
      if (tabId) {
        tabObj = userTabState.state.tabs.find(
          (t) => String(t.id) === String(tabId),
        );
      }
      if (!tabObj) {
        tabObj = userTabState.state.tabs[0];
      }
      columnOrder = tabObj?.columnOrder || null;
    }
    res.json({ columnOrder });
  } catch (err) {
    res
      .status(500)
      .json({ message: err.message || "Failed to get column order" });
  }
});

// GET: Get task order for a tab (flat array, not per-group)
router.get("/tabstate/taskOrder", protect, async (req, res) => {
  try {
    const { tabKey, tabId } = req.query;
    if (!tabKey) return res.status(400).json({ message: "tabKey is required" });
    validateTabKey(tabKey);
    const userId = req.user.id;
    const userTabState = await UserTabState.findOne({ user: userId, tabKey });
    let taskOrder = null;
    let groupOrder = null;

    if (
      userTabState?.state?.tabs &&
      Array.isArray(userTabState.state.tabs) &&
      userTabState.state.tabs.length > 0
    ) {
      let tabObj;
      if (tabId) {
        tabObj = userTabState.state.tabs.find(
          (t) => String(t.id) === String(tabId),
        );
      }
      if (!tabObj) {
        tabObj = userTabState.state.tabs[0];
      }
      if (tabObj && Array.isArray(tabObj.taskOrder)) {
        taskOrder = tabObj.taskOrder;
      }
      if (tabObj && Array.isArray(tabObj.groupOrder)) {
        groupOrder = tabObj.groupOrder;
      }
    } else if (userTabState?.state?.rowOrder) {
      // Legacy support for old rowOrder structure
      taskOrder = userTabState.state.rowOrder;
      if (userTabState?.state?.groupOrder) {
        groupOrder = userTabState.state.groupOrder;
      }
    }
    res.json({ taskOrder, groupOrder });
  } catch (err) {
    res
      .status(500)
      .json({ message: err.message || "Failed to get task order" });
  }
});

// PATCH: Update group order for a tab
router.patch("/tabstate/groupOrder", protect, async (req, res) => {
  try {
    const { tabKey, groupOrder, tabId } = req.body;
    validateTabKey(tabKey);
    if (!tabKey || !Array.isArray(groupOrder)) {
      return res
        .status(400)
        .json({ message: "tabKey and groupOrder array are required" });
    }
    const userId = req.user.id;
    let userTabState = await UserTabState.findOne({ user: userId, tabKey });
    if (!userTabState) {
      return res.status(400).json({
        message: "Tab state must be initialized before updating groupOrder.",
      });
    }
    if (!userTabState.state) userTabState.state = {};

    // Ensure tabs array exists for all tab types now
    if (!Array.isArray(userTabState.state.tabs)) {
      userTabState.state.tabs = [];
    }

    // Find the tab. Never create a partial tab object here: a tab that only
    // has { id } crashes the Tasks page migration on load and used to lead to
    // the whole tab list being reset to a single default tab.
    let tabObj;
    if (tabId) {
      tabObj = userTabState.state.tabs.find(
        (t) => String(t.id) === String(tabId),
      );
      if (!tabObj) {
        return res.status(404).json({ message: "Tab not found" });
      }
    } else if (userTabState.state.tabs.length > 0) {
      tabObj = userTabState.state.tabs[0];
    } else {
      return res.status(400).json({ message: "tabId is required" });
    }

    // Store groupOrder in the tab object
    tabObj.groupOrder = groupOrder;
    userTabState.markModified("state.tabs");
    await userTabState.save();
    res.json({ success: true, groupOrder: groupOrder });
  } catch (err) {
    res
      .status(500)
      .json({ message: err.message || "Failed to update group order" });
  }
});

// GET: Get group order for a tab
router.get("/tabstate/groupOrder", protect, async (req, res) => {
  try {
    const { tabKey, tabId } = req.query;
    if (!tabKey) return res.status(400).json({ message: "tabKey is required" });
    validateTabKey(tabKey);
    const userId = req.user.id;
    const userTabState = await UserTabState.findOne({ user: userId, tabKey });
    let groupOrder = null;

    if (
      userTabState?.state?.tabs &&
      Array.isArray(userTabState.state.tabs) &&
      userTabState.state.tabs.length > 0
    ) {
      let tabObj;
      if (tabId) {
        tabObj = userTabState.state.tabs.find(
          (t) => String(t.id) === String(tabId),
        );
      }
      if (!tabObj) {
        tabObj = userTabState.state.tabs[0];
      }
      if (tabObj && Array.isArray(tabObj.groupOrder)) {
        groupOrder = tabObj.groupOrder;
      }
    } else if (userTabState?.state?.groupOrder) {
      // Legacy support for old groupOrder structure
      groupOrder = userTabState.state.groupOrder;
    }
    res.json({ groupOrder });
  } catch (err) {
    res
      .status(500)
      .json({ message: err.message || "Failed to get group order" });
  }
});

// DELETE: Remove a specific tab's data from the tabs array
router.delete("/tabstate/deleteTab", protect, async (req, res) => {
  try {
    const { tabKey, tabId } = req.body;
    if (!tabKey || !tabId) {
      return res.status(400).json({ message: "tabKey and tabId are required" });
    }
    validateTabKey(tabKey);
    const userId = req.user.id;
    const userTabState = await UserTabState.findOne({ user: userId, tabKey });

    if (!userTabState) {
      return res.status(404).json({ message: "Tab state not found" });
    }

    if (!userTabState.state) userTabState.state = {};

    // Remove exactly one tab. This is the ONLY endpoint allowed to delete a
    // tab, and it may never delete more than one per request:
    //  - 0 matches  -> nothing to do (idempotent, e.g. a retried request)
    //  - >1 matches -> corrupted/duplicated tab ids, refuse instead of wiping
    //  - 1 match    -> delete it, but never the last remaining tab
    if (Array.isArray(userTabState.state.tabs)) {
      const matchingIndexes = [];
      userTabState.state.tabs.forEach((tab, index) => {
        if (String(tab.id) === String(tabId)) matchingIndexes.push(index);
      });

      if (matchingIndexes.length > 1) {
        console.warn(
          `Refused tab delete for user ${userId} (${tabKey}): tabId "${tabId}" ` +
            `matches ${matchingIndexes.length} stored tabs`,
        );
        return res.status(400).json({
          message: "Refusing to delete more than one tab in a single request",
        });
      }

      if (matchingIndexes.length === 0) {
        return res.json({
          success: true,
          message: "Tab not found, nothing to delete",
        });
      }

      if (userTabState.state.tabs.length === 1) {
        return res
          .status(400)
          .json({ message: "Cannot delete the last remaining tab" });
      }

      const remainingTabs = userTabState.state.tabs.filter(
        (_tab, index) => index !== matchingIndexes[0],
      );

      userTabState.state.tabs = remainingTabs;

      // Keep activeTabId pointing at a tab that still exists
      const activeStillExists = remainingTabs.some(
        (tab) => String(tab.id) === String(userTabState.state.activeTabId),
      );
      if (!activeStillExists) {
        userTabState.state.activeTabId = remainingTabs[0].id;
      }

      userTabState.markModified("state.tabs");
      userTabState.markModified("state.activeTabId");
      await userTabState.save();
    }

    res.json({ success: true, message: "Tab data deleted successfully" });
  } catch (err) {
    console.error("Error deleting tab:", err);
    res
      .status(500)
      .json({ message: err.message || "Failed to delete tab data" });
  }
});

export default router;
