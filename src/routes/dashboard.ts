import { Router } from "express";
import { db } from "../db.js";
import {
  verifyToken,
  verifyAdmin,
  verifyOwner,
} from "../middleware/auth.js";

const r = Router();

// =====================================
// CUSTOMER / GENERAL DASHBOARD SUMMARY
// =====================================

r.get("/summary", verifyToken, async (req, res) => {
  try {
    const id = req.user!.id;

    const [rentals, equipment, favorites] = await Promise.all([
      db().collection("bookings").countDocuments({ customerId: id }),
      db().collection("equipment").countDocuments({ ownerId: id }),
      db().collection("favorites").countDocuments({ userId: id }),
    ]);

    res.json({ rentals, equipment, favorites });
  } catch (error) {
    console.error("Dashboard summary error:", error);
    res.status(500).json({ message: "Could not load dashboard summary" });
  }
});

// =====================================
// ADMIN ANALYTICS SUMMARY
// =====================================

r.get("/admin/analytics", verifyToken, verifyAdmin, async (_req, res) => {
  try {
    const [
      users,
      equipment,
      bookings,
      pending,
      completed,
      payments,
    ] = await Promise.all([
      db().collection("user").countDocuments(),
      db().collection("equipment").countDocuments(),
      db().collection("bookings").countDocuments(),
      db().collection("equipment").countDocuments({
        status: "Pending",
      }),
      db().collection("bookings").countDocuments({
        bookingStatus: "Completed",
      }),
      db()
        .collection("payments")
        .aggregate([
          { $match: { status: "Paid" } },
          {
            $group: {
              _id: null,
              total: {
                $sum: {
                  $divide: ["$amountTotal", 100],
                },
              },
            },
          },
        ])
        .toArray(),
    ]);

    res.json({
      users,
      equipment,
      bookings,
      pending,
      completed,
      revenue: payments[0]?.total || 0,
    });
  } catch (error) {
    console.error("Admin analytics error:", error);
    res.status(500).json({ message: "Could not load admin analytics" });
  }
});

// =====================================
// ADMIN OVERVIEW DETAILS
// =====================================

r.get("/admin/overview", verifyToken, verifyAdmin, async (_req, res) => {
  try {
    const bookingStatuses = [
      "Pending Payment",
      "Confirmed",
      "Approved",
      "Rejected",
      "Completed",
    ];

    const equipmentStatuses = [
      "Pending",
      "Approved",
      "Rejected",
    ];

    const [
      bookingCounts,
      equipmentCounts,
      recentBookings,
      recentEquipment,
      recentUsers,
    ] = await Promise.all([
      Promise.all(
        bookingStatuses.map(async (status) => ({
          status,
          count: await db().collection("bookings").countDocuments({
            bookingStatus: status,
          }),
        }))
      ),

      Promise.all(
        equipmentStatuses.map(async (status) => ({
          status,
          count: await db().collection("equipment").countDocuments({
            status,
          }),
        }))
      ),

      db()
        .collection("bookings")
        .find(
          {},
          {
            projection: {
              equipmentName: 1,
              customerId: 1,
              ownerId: 1,
              bookingStatus: 1,
              paymentStatus: 1,
              totalAmount: 1,
              currency: 1,
              createdAt: 1,
            },
          }
        )
        .sort({ createdAt: -1 })
        .limit(5)
        .toArray(),

      db()
        .collection("equipment")
        .find(
          {},
          {
            projection: {
              name: 1,
              category: 1,
              status: 1,
              ownerId: 1,
              createdAt: 1,
            },
          }
        )
        .sort({ createdAt: -1 })
        .limit(5)
        .toArray(),

      db()
        .collection("user")
        .find(
          {},
          {
            projection: {
              name: 1,
              email: 1,
              role: 1,
              image: 1,
              createdAt: 1,
            },
          }
        )
        .sort({ createdAt: -1 })
        .limit(5)
        .toArray(),
    ]);

    res.json({
      bookingStatuses: bookingCounts,
      equipmentStatuses: equipmentCounts,
      recentBookings,
      recentEquipment,
      recentUsers,
    });
  } catch (error) {
    console.error("Admin overview error:", error);

    res.status(500).json({
      message: "Could not load admin overview",
    });
  }
});

// =====================================
// ADMIN CHART ANALYTICS
// =====================================

r.get("/admin/charts", verifyToken, verifyAdmin, async (_req, res) => {
  try {
    const now = new Date();

    const months: {
      key: string;
      label: string;
    }[] = [];

    for (let i = 5; i >= 0; i--) {
      const date = new Date(
        now.getFullYear(),
        now.getMonth() - i,
        1
      );

      const key = `${date.getFullYear()}-${String(
        date.getMonth() + 1
      ).padStart(2, "0")}`;

      months.push({
        key,
        label: date.toLocaleString("en-US", { month: "short" }),
      });
    }

    const startDate = new Date(
      now.getFullYear(),
      now.getMonth() - 5,
      1
    );

    const bookings = await db()
      .collection("bookings")
      .aggregate([
        {
          $match: {
            createdAt: { $gte: startDate },
          },
        },
        {
          $group: {
            _id: {
              $dateToString: {
                format: "%Y-%m",
                date: "$createdAt",
              },
            },
            total: { $sum: 1 },
          },
        },
      ])
      .toArray();

    const revenue = await db()
      .collection("payments")
      .aggregate([
        {
          $match: {
            status: "Paid",
            createdAt: { $gte: startDate },
          },
        },
        {
          $group: {
            _id: {
              $dateToString: {
                format: "%Y-%m",
                date: "$createdAt",
              },
            },
            total: {
              $sum: {
                $divide: ["$amountTotal", 100],
              },
            },
          },
        },
      ])
      .toArray();

    const categories = await db()
      .collection("equipment")
      .aggregate([
        {
          $group: {
            _id: {
              $ifNull: ["$category", "Uncategorized"],
            },
            total: { $sum: 1 },
          },
        },
        {
          $sort: { total: -1 },
        },
      ])
      .toArray();

    const users = await db()
      .collection("user")
      .aggregate([
        {
          $match: {
            createdAt: { $gte: startDate },
          },
        },
        {
          $group: {
            _id: {
              $dateToString: {
                format: "%Y-%m",
                date: "$createdAt",
              },
            },
            total: { $sum: 1 },
          },
        },
      ])
      .toArray();

    const bookingTrends = months.map((month) => ({
      month: month.label,
      bookings:
        bookings.find((item) => item._id === month.key)?.total || 0,
    }));

    const revenueTrends = months.map((month) => ({
      month: month.label,
      revenue:
        revenue.find((item) => item._id === month.key)?.total || 0,
    }));

    const userGrowth = months.map((month) => ({
      month: month.label,
      users:
        users.find((item) => item._id === month.key)?.total || 0,
    }));

    const equipmentCategories = categories.map((item) => ({
      name: item._id,
      value: item.total,
    }));

    res.json({
      bookingTrends,
      revenueTrends,
      equipmentCategories,
      userGrowth,
    });
  } catch (error) {
    console.error("Admin charts error:", error);

    res.status(500).json({
      message: "Could not load admin chart analytics",
    });
  }
});

// =====================================
// OWNER ANALYTICS
// =====================================

r.get("/owner/analytics", verifyToken, verifyOwner, async (req, res) => {
  try {
    const id = req.user!.id;

    const [equipment, completed, earnings] = await Promise.all([
      db().collection("equipment").countDocuments({
        ownerId: id,
      }),

      db().collection("bookings").countDocuments({
        ownerId: id,
        bookingStatus: "Completed",
      }),

      db()
        .collection("payments")
        .aggregate([
          {
            $match: {
              ownerId: id,
              status: "Paid",
            },
          },
          {
            $group: {
              _id: null,
              total: {
                $sum: {
                  $divide: ["$amountTotal", 100],
                },
              },
            },
          },
        ])
        .toArray(),
    ]);

    res.json({
      equipment,
      completed,
      earnings: earnings[0]?.total || 0,
    });
  } catch (error) {
    console.error("Owner analytics error:", error);

    res.status(500).json({
      message: "Could not load owner analytics",
    });
  }
});

export default r;