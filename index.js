import express from "express";
import cors from "cors";
import "dotenv/config";
import { MongoClient, ObjectId } from "mongodb";
import { createRemoteJWKSet, jwtVerify } from "jose";
import Stripe from "stripe";

const app = express();
const PORT = process.env.PORT || 8000;
const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);

app.post(
    "/api/webhooks/stripe",
    express.raw({ type: "application/json" }),
    async (req, res) => {
        const sig = req.headers["stripe-signature"];
        let event;

        try {
            event = stripe.webhooks.constructEvent(
                req.body,
                sig,
                process.env.STRIPE_WEBHOOK_SECRET
            );
        } catch (err) {
            console.error("Webhook Signature Error:", err.message);
            return res.status(400).send({ message: `Webhook Error: ${err.message}` });
        }

        if (event.type === "checkout.session.completed") {
            const session = event.data.object;

            if (session.payment_status === "paid") {
                const vendorId = String(session.metadata?.vendorId || "").trim();
                const vendorEmail = String(
                    session.metadata?.vendorEmail || session.customer_email || ""
                ).trim();
                const vendorName = String(session.metadata?.vendorName || "").trim();
                const finalAmount = Number(((session.amount_total || 1999) / 100).toFixed(2));
                const currency = String(session.currency || "usd").toUpperCase();

                const vendor = await findUserByIdOrEmail({
                    userId: vendorId,
                    email: vendorEmail,
                });

                if (vendor) {
                    const existingTx = await transactionsCollection.findOne({
                        stripeSessionId: session.id,
                    });

                    if (!existingTx) {
                        await transactionsCollection.insertOne({
                            stripeSessionId: session.id,
                            paymentIntentId: String(session.payment_intent || ""),
                            vendorId: String(vendor.id || vendor._id),
                            vendorEmail: String(vendor.email || vendorEmail).trim(),
                            vendorName: String(
                                vendor.businessName || vendor.name || vendorName || ""
                            ).trim(),
                            plan: "premium",
                            amount: finalAmount,
                            currency,
                            status: "paid",
                            createdAt: new Date(),
                        });
                    }

                    const userFilter = vendor.email
                        ? { email: vendor.email }
                        : ObjectId.isValid(String(vendor._id))
                            ? { _id: new ObjectId(String(vendor._id)) }
                            : { id: String(vendor.id) };

                    await usersCollection.updateOne(userFilter, {
                        $set: {
                            subscriptionPlan: "premium",
                            upgradedAt: vendor.upgradedAt || new Date(),
                            updatedAt: new Date(),
                        },
                    });
                }
            }
        }

        res.send({ received: true });
    }
);

app.use(cors());
app.use(express.json());

const client = new MongoClient(`${process.env.MONGODB_URL}`);

export async function connectToMongoDB() {
    try {
        await client.connect();
        return client;
    } catch (err) {
        console.dir(err);
    }
}

const connectedClient = await connectToMongoDB();
const db = connectedClient.db("pizzahub");
const menuItemsCollection = db.collection("menu");
const usersCollection = db.collection("user");
const ordersCollection = db.collection("order");
const transactionsCollection = db.collection("transactions");

const JWKS = createRemoteJWKSet(
    new URL(`${process.env.CLIENT_URL}/api/auth/jwks`)
);

const findUserByIdOrEmail = async ({ userId, email }) => {
    if (email) {
        return usersCollection.findOne({ email: String(email).trim() });
    }
    if (userId) {
        const idStr = String(userId).trim();
        return usersCollection.findOne(
            ObjectId.isValid(idStr)
                ? { $or: [{ id: idStr }, { _id: new ObjectId(idStr) }] }
                : { id: idStr }
        );
    }
    return null;
};

const verifyToken = async (req, res, next) => {
    try {
        const authHeader = req.headers.authorization;
        if (!authHeader) {
            return res.status(401).send({ message: "Unauthorized" });
        }

        const token = authHeader.split(" ")[1];
        if (!token) {
            return res.status(401).send({ message: "Unauthorized" });
        }

        const { payload } = await jwtVerify(token, JWKS);
        req.user = payload;
        next();
    } catch (error) {
        console.error("Token Verification Error:", error.message);
        return res.status(401).send({ message: "Invalid token" });
    }
};

const requireRoleApi = (...roles) => async (req, res, next) => {
    let role = req.user?.role;

    if (!role) {
        const dbUser = await findUserByIdOrEmail({
            userId: req.user?.sub || req.user?.id || req.user?.userId,
            email: req.user?.email,
        });
        role = dbUser?.role;
        req.dbUser = dbUser;
    }

    if (!role || !roles.includes(role)) {
        return res.status(403).send({ message: "Forbidden" });
    }

    next();
};

app.get("/", (req, res) => {
    res.send("Server Runing ...");
});

// =========================== website part start (public) ========================= //
app.get("/api/menu-items", async (req, res) => {
    const query = { status: { $regex: /^approved$/i } };

    if (req.query.category && req.query.category !== "all") {
        query.category = String(req.query.category);
    }

    if (req.query.location && req.query.location !== "all") {
        query.location = { $regex: String(req.query.location), $options: "i" };
    }

    if (req.query.search && String(req.query.search).trim() !== "") {
        const searchTerm = String(req.query.search).trim();
        query.$or = [
            { itemName: { $regex: searchTerm, $options: "i" } },
            { description: { $regex: searchTerm, $options: "i" } },
        ];
    }

    const sortOption = {};
    if (req.query.sort === "price_asc") {
        sortOption.price = 1;
    } else if (req.query.sort === "price_desc") {
        sortOption.price = -1;
    } else {
        sortOption.createdAt = -1;
        sortOption._id = -1;
    }

    const items = await menuItemsCollection.find(query).sort(sortOption).toArray();

    const vendorIds = [...new Set(items.map((i) => String(i.vendorId || "")).filter(Boolean))];
    const objectIds = vendorIds
        .filter((id) => ObjectId.isValid(id))
        .map((id) => new ObjectId(id));

    const vendorFilter = {
        $or: [
            { _id: { $in: [...objectIds, ...vendorIds] } },
            { id: { $in: vendorIds } },
            { vendorId: { $in: [...objectIds, ...vendorIds] } },
        ],
    };

    const vendorsFromVendors = typeof vendorsCollection !== "undefined"
        ? await vendorsCollection.find(vendorFilter).toArray()
        : [];

    const vendorsFromUsers = typeof usersCollection !== "undefined"
        ? await usersCollection.find(vendorFilter).toArray()
        : [];

    const allVendors = [...vendorsFromVendors, ...vendorsFromUsers];

    const vendorMap = new Map();
    for (const v of allVendors) {
        const name = v.businessName || v.vendorName || v.shopName || v.name || "";
        if (!name) continue;
        if (v._id) vendorMap.set(String(v._id), name);
        if (v.id) vendorMap.set(String(v.id), name);
        if (v.vendorId) vendorMap.set(String(v.vendorId), name);
    }

    let result = items.map((item) => ({
        ...item,
        vendorName: vendorMap.get(String(item.vendorId || "")) || "",
    }));

    if (req.query.search && String(req.query.search).trim() !== "") {
        const term = String(req.query.search).trim().toLowerCase();
        const matchedVendorItems = await menuItemsCollection.find({ status: { $regex: /^approved$/i } }).toArray();
        const extraIds = new Set(result.map((r) => String(r._id)));

        for (const item of matchedVendorItems) {
            const vName = vendorMap.get(String(item.vendorId || "")) || "";
            if (vName.toLowerCase().includes(term) && !extraIds.has(String(item._id))) {
                result.push({ ...item, vendorName: vName });
                extraIds.add(String(item._id));
            }
        }
    }

    res.send({ success: true, items: result });
});

app.get("/api/menu-items/:id", async (req, res) => {
    const { id } = req.params;

    const query = {
        status: "approved",
        ...(ObjectId.isValid(id)
            ? { $or: [{ _id: new ObjectId(id) }, { _id: id }] }
            : { _id: id }),
    };

    const item = await menuItemsCollection.findOne(query);

    if (!item) {
        return res.status(404).send({
            success: false,
            message: "Menu item not found",
        });
    }

    res.send({ success: true, item });
});
// =========================== website part end ========================= //

// =========================== orders part start ========================= //
app.post("/api/orders", verifyToken, requireRoleApi("customer"), async (req, res) => {
    const {
        menuItemId,
        itemName,
        price,
        vendorId,
        vendorName,
        deliveryDate,
        deliveryAddress,
        note,
        customerId,
        customerName,
        customerEmail,
        customerRole,
    } = req.body;

    const resolvedId = customerId || req.user?.sub || req.user?.id || req.user?.userId;
    const resolvedEmail = customerEmail || req.user?.email;

    if (!resolvedId && !resolvedEmail) {
        return res.status(401).send({ success: false, message: "Login required" });
    }

    const dbUser = await findUserByIdOrEmail({ userId: resolvedId, email: resolvedEmail });

    if (dbUser?.isBlocked) {
        return res.status(403).send({
            success: false,
            message: "Your account is blocked. You cannot place orders.",
        });
    }

    const effectiveRole = dbUser?.role || customerRole || req.user?.role;
    if (effectiveRole !== "customer") {
        return res.status(403).send({ success: false, message: "Only customers can order" });
    }

    if (!menuItemId || !deliveryDate || !deliveryAddress) {
        return res.status(400).send({ success: false, message: "Required fields missing" });
    }

    const newOrder = {
        menuItemId,
        itemName,
        price: Number(price),
        vendorId,
        vendorName,
        deliveryDate,
        deliveryAddress,
        note: note || "",
        customerId: dbUser?.id || resolvedId || null,
        customerName: dbUser?.name || customerName || req.user?.name || "",
        customerEmail: dbUser?.email || resolvedEmail || "",
        status: "pending",
        createdAt: new Date(),
    };

    const result = await ordersCollection.insertOne(newOrder);
    res.status(201).send({
        success: true,
        order: { _id: result.insertedId, ...newOrder },
    });
});

app.get("/api/orders", verifyToken, async (req, res) => {
    const { role, vendorId, customerId, customerEmail } = req.query;

    let query = {};

    if (role === "admin") {
        query = {};
    } else if (vendorId) {
        query = { vendorId: String(vendorId) };
    } else if (customerId) {
        query = { customerId: String(customerId) };
    } else if (customerEmail) {
        query = { customerEmail: String(customerEmail) };
    } else {
        return res.send({ success: true, orders: [] });
    }

    const orders = await ordersCollection
        .find(query)
        .sort({ createdAt: -1, _id: -1 })
        .toArray();

    res.send({
        success: true,
        orders,
    });
});

app.patch("/api/orders/:id/cancel", verifyToken, requireRoleApi("customer"), async (req, res) => {
    const { id } = req.params;

    if (!ObjectId.isValid(id)) {
        return res.status(400).send({ success: false, message: "Invalid order ID" });
    }

    const order = await ordersCollection.findOne({ _id: new ObjectId(id) });

    if (!order) {
        return res.status(404).send({ success: false, message: "Order not found" });
    }

    if (order.status !== "pending") {
        return res.status(400).send({
            success: false,
            message: "Only pending orders can be cancelled",
        });
    }

    await ordersCollection.updateOne(
        { _id: new ObjectId(id) },
        { $set: { status: "cancelled", updatedAt: new Date() } }
    );

    res.send({ success: true, message: "Order cancelled successfully" });
});

app.patch("/api/orders/:id/status", verifyToken, requireRoleApi("vendor", "admin"), async (req, res) => {
    const { id } = req.params;
    const { status } = req.body;

    const allowedStatuses = ["pending", "accepted", "preparing", "delivered", "cancelled"];

    if (!ObjectId.isValid(id)) {
        return res.status(400).send({ success: false, message: "Invalid order ID" });
    }

    if (!allowedStatuses.includes(status)) {
        return res.status(400).send({ success: false, message: "Invalid status value" });
    }

    const result = await ordersCollection.updateOne(
        { _id: new ObjectId(id) },
        { $set: { status, updatedAt: new Date() } }
    );

    if (result.matchedCount === 0) {
        return res.status(404).send({ success: false, message: "Order not found" });
    }

    res.send({ success: true, message: `Order marked as ${status}` });
});

app.delete("/api/orders/:id", verifyToken, requireRoleApi("admin"), async (req, res) => {
    const { id } = req.params;

    if (!ObjectId.isValid(id)) {
        return res.status(400).send({ success: false, message: "Invalid order ID" });
    }

    const result = await ordersCollection.deleteOne({ _id: new ObjectId(id) });

    if (result.deletedCount === 0) {
        return res.status(404).send({ success: false, message: "Order not found" });
    }

    res.send({ success: true, message: "Order deleted successfully" });
});
// =========================== orders part end ========================= //

// =========================== customer, vendor & admin profile ========================= //
app.route("/api/customer/profile")
    .get(verifyToken, requireRoleApi("customer"), async (req, res) => {
        const { email, userId } = req.query;
        const targetEmail = email || req.user?.email;
        const targetId = userId || req.user?.sub || req.user?.id || req.user?.userId;

        if (!targetEmail && !targetId) {
            return res.status(400).send({
                success: false,
                message: "Email or userId is required",
            });
        }

        const profile = await findUserByIdOrEmail({ userId: targetId, email: targetEmail });

        if (!profile) {
            return res.status(404).send({
                success: false,
                message: "Customer profile not found",
            });
        }

        res.send({ success: true, profile });
    })
    .patch(verifyToken, requireRoleApi("customer"), async (req, res) => {
        const { userId, email, name, phone, address, image } = req.body;
        const targetEmail = email || req.user?.email;
        const targetId = userId || req.user?.sub || req.user?.id || req.user?.userId;

        if (!targetId && !targetEmail) {
            return res.status(400).send({
                success: false,
                message: "User ID or email is required",
            });
        }

        const filter = targetEmail
            ? { email: String(targetEmail).trim() }
            : ObjectId.isValid(String(targetId))
                ? { $or: [{ _id: new ObjectId(String(targetId)) }, { id: String(targetId) }] }
                : { id: String(targetId) };

        const result = await usersCollection.updateOne(filter, {
            $set: {
                name: name || "",
                phone: phone || "",
                address: address || "",
                image: image || "",
                updatedAt: new Date(),
            },
        });

        if (result.matchedCount === 0) {
            return res.status(404).send({
                success: false,
                message: "Customer profile not found",
            });
        }

        res.send({ success: true, message: "Customer profile updated successfully" });
    });

app.route("/api/vendor/profile")
    .get(verifyToken, requireRoleApi("vendor"), async (req, res) => {
        const { email, userId } = req.query;
        const targetEmail = email || req.user?.email;
        const targetId = userId || req.user?.sub || req.user?.id || req.user?.userId;

        if (!targetEmail && !targetId) {
            return res.status(400).send({
                success: false,
                message: "Email or userId is required",
            });
        }

        const profile = await findUserByIdOrEmail({ userId: targetId, email: targetEmail });

        if (!profile) {
            return res.status(404).send({
                success: false,
                message: "Vendor profile not found",
            });
        }

        res.send({ success: true, profile });
    })
    .patch(verifyToken, requireRoleApi("vendor"), async (req, res) => {
        const {
            userId,
            email,
            name,
            businessName,
            phone,
            address,
            description,
            image,
        } = req.body;

        const targetEmail = email || req.user?.email;
        const targetId = userId || req.user?.sub || req.user?.id || req.user?.userId;

        if (!targetId && !targetEmail) {
            return res.status(400).send({
                success: false,
                message: "User ID or email is required",
            });
        }

        const filter = targetEmail
            ? { email: String(targetEmail).trim() }
            : ObjectId.isValid(String(targetId))
                ? { $or: [{ _id: new ObjectId(String(targetId)) }, { id: String(targetId) }] }
                : { id: String(targetId) };

        const result = await usersCollection.updateOne(filter, {
            $set: {
                name: name || "",
                businessName: businessName || "",
                vendorName: businessName || "",
                phone: phone || "",
                address: address || "",
                description: description || "",
                image: image || "",
                updatedAt: new Date(),
            },
        });

        if (result.matchedCount === 0) {
            return res.status(404).send({
                success: false,
                message: "Vendor profile not found",
            });
        }

        res.send({ success: true, message: "Profile updated successfully" });
    });

app.route("/api/admin/profile")
    .get(verifyToken, requireRoleApi("admin"), async (req, res) => {
        const { email, userId } = req.query;
        const targetEmail = email || req.user?.email;
        const targetId = userId || req.user?.sub || req.user?.id || req.user?.userId;

        if (!targetEmail && !targetId) {
            return res.status(400).send({
                success: false,
                message: "Email or userId is required",
            });
        }

        const profile = await findUserByIdOrEmail({ userId: targetId, email: targetEmail });

        if (!profile) {
            return res.status(404).send({
                success: false,
                message: "Admin profile not found",
            });
        }

        res.send({ success: true, profile });
    })
    .patch(verifyToken, requireRoleApi("admin"), async (req, res) => {
        const { userId, email, name, phone, address, image } = req.body;
        const targetEmail = email || req.user?.email;
        const targetId = userId || req.user?.sub || req.user?.id || req.user?.userId;

        if (!targetId && !targetEmail) {
            return res.status(400).send({
                success: false,
                message: "User ID or email is required",
            });
        }

        const filter = targetEmail
            ? { email: String(targetEmail).trim() }
            : ObjectId.isValid(String(targetId))
                ? { $or: [{ _id: new ObjectId(String(targetId)) }, { id: String(targetId) }] }
                : { id: String(targetId) };

        const result = await usersCollection.updateOne(filter, {
            $set: {
                name: name || "",
                phone: phone || "",
                address: address || "",
                image: image || "",
                updatedAt: new Date(),
            },
        });

        if (result.matchedCount === 0) {
            return res.status(404).send({
                success: false,
                message: "Admin profile not found",
            });
        }

        res.send({ success: true, message: "Admin profile updated successfully" });
    });

// =========================== vendor menu part ========================= //
app.get("/api/menu-items/vendor/:vendorId", verifyToken, requireRoleApi("vendor"), async (req, res) => {
    const vendor = await findUserByIdOrEmail({ userId: req.params.vendorId });
    const items = await menuItemsCollection
        .find({ vendorId: req.params.vendorId })
        .sort({ createdAt: -1 })
        .toArray();

    res.send({
        success: true,
        items,
        isPremium: vendor?.subscriptionPlan === "premium",
    });
});

app.post("/api/menu-items", verifyToken, requireRoleApi("vendor"), async (req, res) => {
    const { vendorId, itemName, category, description, price, location, image, imageUrl } = req.body;
    const resolvedVendorId = vendorId || req.user?.sub || req.user?.id || req.user?.userId;

    if (!resolvedVendorId) {
        return res.status(400).send({ success: false, message: "vendorId is required" });
    }

    const vendor = await findUserByIdOrEmail({ userId: resolvedVendorId });
    const isPremium = vendor?.subscriptionPlan === "premium";

    const activeCount = await menuItemsCollection.countDocuments({
        vendorId: resolvedVendorId,
        status: { $in: ["pending", "approved"] },
    });

    if (!isPremium && activeCount >= 3) {
        return res.send({ success: false, message: "Free plan limit: max 3 active items" });
    }

    const newItem = {
        vendorId: resolvedVendorId,
        itemName,
        category,
        description: description || "",
        price: Number(price),
        location,
        image: (image || imageUrl || "").trim(),
        status: "pending",
        createdAt: new Date(),
    };

    const result = await menuItemsCollection.insertOne(newItem);
    res.send({
        success: true,
        message: "Menu item added successfully!",
        _id: result.insertedId,
        ...newItem,
    });
});

app.patch("/api/menu-items/:id/status", verifyToken, requireRoleApi("vendor"), async (req, res) => {
    const { id } = req.params;
    const { vendorId, status } = req.body;

    if (!ObjectId.isValid(id)) {
        return res.send({ success: false, message: "Invalid menu item ID" });
    }

    const allowedVendorStatuses = ["inactive", "pending"];
    if (!allowedVendorStatuses.includes(status)) {
        return res.send({ success: false, message: "Invalid status for vendor" });
    }

    if (status === "pending") {
        const vendor = await findUserByIdOrEmail({ userId: vendorId });
        const isPremium = vendor?.subscriptionPlan === "premium";
        const activeCount = await menuItemsCollection.countDocuments({
            vendorId,
            _id: { $ne: new ObjectId(id) },
            status: { $in: ["pending", "approved"] },
        });

        if (!isPremium && activeCount >= 3) {
            return res.send({ success: false, message: "Free plan limit: max 3 active items" });
        }
    }

    const result = await menuItemsCollection.updateOne(
        { _id: new ObjectId(id), ...(vendorId ? { vendorId } : {}) },
        { $set: { status } }
    );

    if (result.matchedCount === 0) {
        return res.send({ success: false, message: "Menu item not found" });
    }

    res.send({ success: true, message: `Menu item marked as ${status}!` });
});

app.patch("/api/menu-items/:id", verifyToken, requireRoleApi("vendor"), async (req, res) => {
    const { id } = req.params;
    const { vendorId, itemName, category, price, location, description, image, imageUrl } = req.body;

    if (!ObjectId.isValid(id)) {
        return res.send({ success: false, message: "Invalid menu item ID" });
    }

    const updatedFields = {
        itemName,
        category,
        price: Number(price),
        location,
        description: description || "",
        image: (image ?? imageUrl ?? "").trim(),
        status: "pending",
    };

    const result = await menuItemsCollection.updateOne(
        { _id: new ObjectId(id), ...(vendorId ? { vendorId } : {}) },
        { $set: updatedFields }
    );

    if (result.matchedCount === 0) {
        return res.send({ success: false, message: "Menu item not found" });
    }

    res.send({ success: true, message: "Menu item updated successfully!" });
});

app.delete("/api/menu-items/:id", verifyToken, requireRoleApi("vendor"), async (req, res) => {
    const { id } = req.params;
    const vendorId = req.body?.vendorId || req.query?.vendorId;

    if (!ObjectId.isValid(id)) {
        return res.send({ success: false, message: "Invalid menu item ID" });
    }

    const result = await menuItemsCollection.deleteOne({
        _id: new ObjectId(id),
        ...(vendorId ? { vendorId } : {}),
    });

    if (result.deletedCount === 0) {
        return res.send({ success: false, message: "Menu item not found" });
    }

    res.send({ success: true, message: "Menu item deleted successfully!" });
});

// =========================== admin part start ========================= //
app.get("/api/admin/menu-items", verifyToken, requireRoleApi("admin"), async (req, res) => {
    const status = req.query.status ? String(req.query.status) : "";
    const filter = status && status !== "all" ? { status } : {};

    const items = await menuItemsCollection
        .find(filter)
        .sort({ createdAt: -1, _id: -1 })
        .toArray();

    res.send({ success: true, items });
});

app.patch("/api/admin/menu-items/:id/status", verifyToken, requireRoleApi("admin"), async (req, res) => {
    const { id } = req.params;
    const { status } = req.body;

    if (!ObjectId.isValid(id)) {
        return res.send({ success: false, message: "Invalid menu item ID" });
    }

    const allowedAdminStatuses = ["approved", "rejected"];
    if (!allowedAdminStatuses.includes(status)) {
        return res.send({
            success: false,
            message: "Admin can only set status to approved or rejected",
        });
    }

    const result = await menuItemsCollection.updateOne(
        { _id: new ObjectId(id) },
        { $set: { status } }
    );

    if (result.matchedCount === 0) {
        return res.send({ success: false, message: "Menu item not found" });
    }

    res.send({ success: true, message: `Menu item marked as ${status}!` });
});

app.delete("/api/admin/menu-items/:id", verifyToken, requireRoleApi("admin"), async (req, res) => {
    const { id } = req.params;

    if (!ObjectId.isValid(id)) {
        return res.send({ success: false, message: "Invalid menu item ID" });
    }

    const result = await menuItemsCollection.deleteOne({ _id: new ObjectId(id) });

    if (result.deletedCount === 0) {
        return res.send({ success: false, message: "Menu item not found" });
    }

    res.send({ success: true, message: "Menu item deleted successfully!" });
});

app.get("/api/users", verifyToken, requireRoleApi("admin"), async (req, res) => {
    const users = await usersCollection.find({}).toArray();
    res.send({ success: true, users });
});

app.patch("/api/users/:id/block", verifyToken, requireRoleApi("admin"), async (req, res) => {
    const filter = ObjectId.isValid(req.params.id)
        ? { $or: [{ _id: new ObjectId(req.params.id) }, { id: req.params.id }] }
        : { id: req.params.id };

    const targetUser = await usersCollection.findOne(filter);
    if (!targetUser) {
        return res.status(404).send({ success: false, message: "User not found" });
    }
    if (targetUser.role === "admin") {
        return res.status(403).send({ success: false, message: "Admin cannot be blocked" });
    }

    const isBlocked =
        typeof req.body.isBlocked === "boolean"
            ? req.body.isBlocked
            : !targetUser.isBlocked;

    await usersCollection.updateOne(filter, {
        $set: { isBlocked, updatedAt: new Date() },
    });

    res.send({
        success: true,
        isBlocked,
        message: isBlocked ? "User blocked" : "User unblocked",
    });
});

app.delete("/api/users/:id", verifyToken, requireRoleApi("admin"), async (req, res) => {
    const filter = ObjectId.isValid(req.params.id)
        ? { $or: [{ _id: new ObjectId(req.params.id) }, { id: req.params.id }] }
        : { id: req.params.id };

    const targetUser = await usersCollection.findOne(filter);
    if (!targetUser) {
        return res.status(404).send({ success: false, message: "User not found" });
    }
    if (targetUser.role === "admin") {
        return res.status(403).send({ success: false, message: "Admin cannot be deleted" });
    }

    await usersCollection.deleteOne(filter);
    res.send({ success: true, message: "User deleted" });
});
// =========================== admin part end ========================= //

// dashboard overview data for customer, vendor, admin
app.get("/api/dashboard/overview", verifyToken, async (req, res) => {
    const { role = "customer", email = "", userId = "" } = req.query;

    if (role !== "admin" && !email && !userId) {
        return res.send({ success: true, totalOrders: 0, statusCounts: {}, recentOrders: [] });
    }

    const query =
        role === "admin"
            ? {}
            : role === "vendor"
                ? { $or: [{ vendorEmail: email }, { sellerEmail: email }, { vendorId: email }, { vendorId: userId }] }
                : { $or: [{ customerEmail: email }, { email }, { customerId: userId }] };

    const orders = await ordersCollection.find(query).sort({ createdAt: -1, _id: -1 }).toArray();

    const statusCounts = orders.reduce((acc, o) => {
        const key = (o.status || "pending").toLowerCase();
        acc[key] = (acc[key] || 0) + 1;
        return acc;
    }, {});

    res.send({
        success: true,
        totalOrders: orders.length,
        statusCounts,
        recentOrders: orders.slice(0, 5),
    });
});

// subscription status check (webhook already activates premium & records transaction)
app.post(
    "/api/vendor/subscription/confirm",
    verifyToken,
    requireRoleApi("vendor"),
    async (req, res) => {
        const { stripeSessionId = "", vendorId = "", vendorEmail = "" } = req.body || {};

        const resolvedVendorId = String(
            vendorId || req.user?.sub || req.user?.id || req.user?.userId || ""
        ).trim();
        const resolvedVendorEmail = String(vendorEmail || req.user?.email || "").trim();

        const vendor = await findUserByIdOrEmail({
            userId: resolvedVendorId,
            email: resolvedVendorEmail,
        });

        if (!vendor) {
            return res.status(404).send({
                success: false,
                message: "Vendor not found",
            });
        }

        if (stripeSessionId) {
            try {
                const session = await stripe.checkout.sessions.retrieve(
                    String(stripeSessionId).trim()
                );
                const metaVendorId = String(session.metadata?.vendorId || "").trim();
                const metaVendorEmail = String(
                    session.metadata?.vendorEmail || session.customer_email || ""
                )
                    .trim()
                    .toLowerCase();

                const belongsToVendor =
                    (metaVendorId &&
                        [String(vendor.id || ""), String(vendor._id || "")].includes(metaVendorId)) ||
                    (metaVendorEmail &&
                        vendor.email &&
                        metaVendorEmail === String(vendor.email).trim().toLowerCase());

                if (!belongsToVendor) {
                    return res.status(403).send({
                        success: false,
                        message: "This checkout session does not belong to this vendor",
                    });
                }
            } catch (err) {
                return res.status(400).send({
                    success: false,
                    message: "Invalid Stripe session ID",
                });
            }
        }

        const isPremium = vendor.subscriptionPlan === "premium";

        res.send({
            success: true,
            isPremium,
            subscriptionPlan: isPremium ? "premium" : "free",
            message: isPremium
                ? "Premium plan is active!"
                : "Payment pending webhook verification.",
        });
    }
);

// all transactions 
app.get(
    "/api/admin/transactions",
    verifyToken,
    requireRoleApi("admin"),
    async (req, res) => {
        const transactions = await transactionsCollection
            .find({})
            .sort({ createdAt: -1, _id: -1 })
            .toArray();

        const totalRevenue = transactions.reduce(
            (sum, tx) => sum + (Number(tx.amount) || 0),
            0
        );

        res.send({
            success: true,
            transactions,
            totalRevenue: Number(totalRevenue.toFixed(2)),
        });
    }
);
if (!process.env.VERCEL) {
    app.listen(PORT, () => {
        console.log(`Server running on port ${PORT}`);
    });
}

export default app;