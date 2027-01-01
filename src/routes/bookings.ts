import { Router } from "express";
import Stripe from "stripe";
import { db, ObjectId } from "../db.js";
import {
  verifyToken,
  verifyRenter,
  verifyOwner,
  verifyAdmin,
} from "../middleware/auth.js";
import { config } from "../config.js";

const r = Router();

const stripe = config.stripeSecret
  ? new Stripe(config.stripeSecret)
  : null;

// ==========================================
// CREATE STRIPE CHECKOUT
// ==========================================

r.post("/checkout", verifyToken, verifyRenter, async (req, res) => {
  let bookingId: ObjectId | null = null;
  let stripeSessionId: string | null = null;

  try {
    if (!stripe) {
      return res.status(503).json({
        message: "Stripe is not configured",
      });
    }

    const {
      equipmentId,
      startDate,
      endDate,
      quantity,
      phone,
      address,
      notes,
    } = req.body;

    // Validate equipment ID
    if (
      typeof equipmentId !== "string" ||
      !ObjectId.isValid(equipmentId)
    ) {
      return res.status(400).json({
        message: "Invalid equipment ID",
      });
    }

    // Validate required fields
    if (
      typeof startDate !== "string" ||
      typeof endDate !== "string" ||
      typeof phone !== "string" ||
      typeof address !== "string"
    ) {
      return res.status(400).json({
        message: "Please complete all required fields",
      });
    }

    const cleanPhone = phone.trim();
    const cleanAddress = address.trim();
    const cleanNotes =
      typeof notes === "string" ? notes.trim() : "";

    if (
      cleanPhone.length < 7 ||
      cleanPhone.length > 20 ||
      cleanAddress.length < 5 ||
      cleanAddress.length > 500 ||
      cleanNotes.length > 1000
    ) {
      return res.status(400).json({
        message: "Invalid phone, address or notes",
      });
    }

    // Validate dates
    const start = new Date(startDate);
    const end = new Date(endDate);

    const today = new Date();
    today.setUTCHours(0, 0, 0, 0);

    if (
      !Number.isFinite(start.getTime()) ||
      !Number.isFinite(end.getTime()) ||
      start < today ||
      end <= start
    ) {
      return res.status(400).json({
        message: "Please select valid rental dates",
      });
    }

    // Validate quantity
    const qty = Number(quantity);

    if (
      !Number.isInteger(qty) ||
      qty < 1 ||
      qty > 100
    ) {
      return res.status(400).json({
        message: "Invalid rental quantity",
      });
    }

    // Find approved equipment
    const item = await db()
      .collection("equipment")
      .findOne({
        _id: new ObjectId(equipmentId),
        status: "Approved",
        availability: true,
      });

    if (!item) {
      return res.status(404).json({
        message: "Equipment not found or unavailable",
      });
    }

    // Prevent owner from renting own equipment
    if (String(item.ownerId) === req.user!.id) {
      return res.status(403).json({
        message: "You cannot rent your own equipment",
      });
    }

    // Check available quantity
    const availableQuantity = Number(item.quantity);

    if (
      !Number.isInteger(availableQuantity) ||
      availableQuantity < 1 ||
      qty > availableQuantity
    ) {
      return res.status(409).json({
        message: "Equipment unavailable in requested quantity",
      });
    }

    // Calculate rental duration
    const millisecondsPerDay = 24 * 60 * 60 * 1000;

    const days = Math.max(
      1,
      Math.ceil(
        (end.getTime() - start.getTime()) /
          millisecondsPerDay
      )
    );

    let units = days;

    if (item.rentalType === "Weekly") {
      units = Math.ceil(days / 7);
    } else if (item.rentalType === "Monthly") {
      units = Math.ceil(days / 30);
    }

    // Calculate total price
    const price = Number(item.price);
    const total = price * units * qty;

    if (
      !Number.isFinite(price) ||
      price <= 0 ||
      !Number.isFinite(total) ||
      total <= 0 ||
      total > 99999999
    ) {
      return res.status(400).json({
        message: "Invalid rental amount",
      });
    }

    // Create booking
    const booking = {
      equipmentId,
      customerId: req.user!.id,
      ownerId: item.ownerId,
      equipmentName: item.name,

      startDate: start,
      endDate: end,

      quantity: qty,

      phone: cleanPhone,
      address: cleanAddress,
      notes: cleanNotes,

      totalAmount: total,
      currency: "usd",

      paymentStatus: "Pending",
      bookingStatus: "Pending Payment",

      createdAt: new Date(),
    };

    const inserted = await db()
      .collection("bookings")
      .insertOne(booking);

    bookingId = inserted.insertedId;

    // Create Stripe Checkout Session
    const session = await stripe.checkout.sessions.create({
      mode: "payment",

      line_items: [
        {
          quantity: 1,

          price_data: {
            currency: "usd",
            unit_amount: Math.round(total * 100),

            product_data: {
              name: `GearLoop rental: ${item.name}`,
            },
          },
        },
      ],

      metadata: {
        bookingId: inserted.insertedId.toString(),
      },

      success_url:
        `${config.clientUrl}/payment/success?session_id={CHECKOUT_SESSION_ID}`,

      cancel_url:
        `${config.clientUrl}/payment/cancel?booking_id=${inserted.insertedId}`,
    });

    stripeSessionId = session.id;

    if (!session.url) {
      throw new Error("Stripe checkout URL was not generated");
    }

    // Save Stripe session ID
    await db()
      .collection("bookings")
      .updateOne(
        {
          _id: inserted.insertedId,
        },
        {
          $set: {
            stripeSessionId: session.id,
          },
        }
      );

    return res.json({
      url: session.url,
    });

  } catch (error) {
    console.error("Checkout error:", error);

    // Expire incomplete Stripe session
    if (stripeSessionId && stripe) {
      try {
        await stripe.checkout.sessions.expire(
          stripeSessionId
        );
      } catch (expireError) {
        console.error(
          "Stripe session expiration error:",
          expireError
        );
      }
    }

    // Remove incomplete pending booking
    if (bookingId) {
      try {
        await db()
          .collection("bookings")
          .deleteOne({
            _id: bookingId,
            paymentStatus: "Pending",
          });
      } catch (cleanupError) {
        console.error(
          "Booking cleanup error:",
          cleanupError
        );
      }
    }

    return res.status(500).json({
      message: "Could not start checkout",
    });
  }
});

// ==========================================
// CUSTOMER: GET OWN BOOKINGS
// ==========================================

r.get("/mine", verifyToken, verifyRenter, async (req, res) => {
  try {
    const bookings = await db()
      .collection("bookings")
      .find({
        customerId: req.user!.id,
      })
      .sort({
        createdAt: -1,
      })
      .toArray();

    return res.json({
      bookings,
    });

  } catch (error) {
    console.error("Customer bookings error:", error);

    return res.status(500).json({
      message: "Could not load your bookings",
    });
  }
});

// ==========================================
// OWNER: GET OWN RENTAL REQUESTS
// ==========================================

r.get("/owner", verifyToken, verifyOwner, async (req, res) => {
  try {
    const bookings = await db()
      .collection("bookings")
      .find({
        ownerId: req.user!.id,
      })
      .sort({
        createdAt: -1,
      })
      .toArray();

    return res.json({
      bookings,
    });

  } catch (error) {
    console.error("Owner bookings error:", error);

    return res.status(500).json({
      message: "Could not load rental requests",
    });
  }
});

// ==========================================
// ADMIN: GET ALL BOOKINGS
// ==========================================

r.get("/all", verifyToken, verifyAdmin, async (_req, res) => {
  try {
    const bookings = await db()
      .collection("bookings")
      .find()
      .sort({
        createdAt: -1,
      })
      .toArray();

    return res.json({
      bookings,
    });

  } catch (error) {
    console.error("Admin bookings error:", error);

    return res.status(500).json({
      message: "Could not load all bookings",
    });
  }
});

// ==========================================
// OWNER / ADMIN: UPDATE BOOKING STATUS
// ==========================================

r.patch("/:id/status", verifyToken, async (req, res) => {
  try {
    const id = String(req.params.id ?? "");

    if (!ObjectId.isValid(id)) {
      return res.status(400).json({
        message: "Invalid booking ID",
      });
    }

    const booking = await db()
      .collection("bookings")
      .findOne({
        _id: new ObjectId(id),
      });

    if (!booking) {
      return res.status(404).json({
        message: "Booking not found",
      });
    }

    // Check authorization
    if (
      req.user!.role !== "Admin" &&
      (
        req.user!.role !== "Owner" ||
        String(booking.ownerId) !== req.user!.id
      )
    ) {
      return res.status(403).json({
        message: "Forbidden",
      });
    }

    const allowedStatuses = [
      "Approved",
      "Rejected",
      "Completed",
    ];

    if (!allowedStatuses.includes(req.body.status)) {
      return res.status(400).json({
        message: "Invalid booking status",
      });
    }

    // Only paid bookings can be updated
    if (booking.paymentStatus !== "Paid") {
      return res.status(400).json({
        message: "Only paid bookings can be updated",
      });
    }

    // Prevent updating finalized bookings
    if (
      booking.bookingStatus === "Rejected" ||
      booking.bookingStatus === "Completed"
    ) {
      return res.status(400).json({
        message: "This booking can no longer be updated",
      });
    }

    await db()
      .collection("bookings")
      .updateOne(
        {
          _id: booking._id,
        },
        {
          $set: {
            bookingStatus: req.body.status,
            updatedAt: new Date(),
          },
        }
      );

    return res.json({
      message: "Booking updated successfully",
    });

  } catch (error) {
    console.error("Booking status update error:", error);

    return res.status(500).json({
      message: "Could not update booking",
    });
  }
});

export default r;