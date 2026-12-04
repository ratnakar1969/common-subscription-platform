import { pool } from "../config/postgres.js";
import { razorpay } from "../config/razorpay.js";
import { findActivePlanForOrder, findOrderByIdempotencyKey, findActiveSubscription, findPendingOrder, insertOrder, saveRazorpayOrder, markOrderFailed, markPendingOrderCancelled } from "../model/ordersModel.js";

const fail = (statusCode, publicMessage) => {
  const error = new Error(publicMessage);
  error.statusCode = statusCode;
  error.publicMessage = publicMessage;
  throw error;
};


const checkExistingRazorpayPayment = async (razorpayOrderId) => {

  const payments = await razorpay.orders.fetchPayments(razorpayOrderId);
  const items = payments.items ?? [];
  const capturedPayment = items.find((payment) => payment.status === "captured");

  if (capturedPayment) {
    return { safeToSwitch: false, reason: "Payment Captured" };
  }

  const pendingPayment = items.find((payment) =>
    payment.status === "authorized" ||
    payment.status === "created"
  );

  if (pendingPayment) {
    return { safeToSwitch: false, reason: "Payment is pending" };
  }

  return { safeToSwitch: true };
};


const formatExistingOrder = (order) => ({
  orderId: order.id,
  razorpayOrderId: order.razorpay_order_id,
  amountPaise: Number(order.amount_paise),
  currency: order.currency,
  status: order.status,
  keyId: process.env.RAZORPAY_KEY_ID,
});


const calculateUpgradePricePaise = ({ targetPricePaise, amountPaidPaise, remainingMs, originalDurationDays }) => {
  
  const durationMs = Number(originalDurationDays) * 24 * 60 * 60 * 1000;

  if (
    !Number.isSafeInteger(targetPricePaise) ||
    !Number.isSafeInteger(amountPaidPaise) ||
    targetPricePaise <= 0 ||
    amountPaidPaise <= 0 ||
    !Number.isFinite(remainingMs) ||
    !Number.isFinite(durationMs) ||
    durationMs <= 0
  ) {
    throw new Error("Invalid upgrade pricing inputs");
  }

  const remainingRatio = Math.min(Math.max(remainingMs / durationMs, 0), 1);

  const unusedValuePaise = Math.round(amountPaidPaise * remainingRatio);

  return targetPricePaise - unusedValuePaise;
};


export const createOrderService = async ({product, planCode, externalUserId, idempotencyKey }) => {
  let client;
  let orderId;
  let transactionOpen = false;

  try {
    client = await pool.connect();

    await client.query("BEGIN");
    transactionOpen = true;

    await client.query(
      `SELECT pg_advisory_xact_lock(
        hashtext($1),
        hashtext($2)
      )`,
      [String(product.id), String(externalUserId)]
    );

    const plan = await findActivePlanForOrder( client, product.id, planCode );

    if (!plan) {
      fail(404, "Active plan not found for this product");
    }

    const amountPaise = Number(plan.effective_price_paise);

    if (!Number.isSafeInteger(amountPaise) || amountPaise < 0) {
      fail(500, "Plan price is invalid");
    }

    if (amountPaise === 0) {
      fail(400, "This is a free plan. Use the free-plan activation flow.");
    }

    let existing = await findOrderByIdempotencyKey( client, product.id, externalUserId, idempotencyKey );

    if (existing) {
      if ( String(existing.plan_id) !== String(plan.id) || Number(existing.amount_paise) !== amountPaise) {
        fail(409, "Idempotency key was already used for a different order");
      }

      if (existing.razorpay_order_id) {
        await client.query("COMMIT");
        transactionOpen = false;

        return {
          statusCode: 200,
          data: formatExistingOrder(existing),
        };
      }

      if (existing.status === "failed") {
        fail(409,"Previous order creation failed. Retry with a new Idempotency-Key.");
      }

      // Don't create a second gateway order for an unresolved order.
      fail(409, "Order creation is already in progress. Retry shortly.");
    }

    // Block new orders if the user already has an active subscription.
    // Check whether the user already has an active subscription.
    const activeSubscription = await findActiveSubscription(client, product.id, externalUserId);

    if (activeSubscription) {

      const currentPlanCode = String( activeSubscription.plan_code || "" ).trim().toUpperCase();
      const requestedPlanCode = String( planCode || "").trim().toUpperCase();

      // Allow PRO -> ELITE upgrade through the upgrade API.
      if ( currentPlanCode === "PRO" && requestedPlanCode === "ELITE") {

        const error = new Error("UPGRADE REQUIRED");

        error.statusCode = 409;
        error.publicMessage = "UPGRADE REQUIRED";

        throw error;
      }

      // Prevent purchasing the same plan or downgrading.
      fail(409, "You already have an active subscription.");
    }

    // Block new orders if the user has another pending order.
    const pendingOrder = await findPendingOrder(client, product.id, externalUserId);

    if (pendingOrder) {
      console.log("Existing pending order:", pendingOrder);

      // A different plan should trigger the unfinished-payment dialog.
      if (
        String(pendingOrder.plan_id) !== String(plan.id) ||
        Number(pendingOrder.amount_paise) !== amountPaise
      ) {

        const error = new Error("Pending order for different plan");

        error.statusCode = 409;
        error.publicMessage = "You have an unfinished payment for another plan.";
        error.pendingOrder = {
          orderId: pendingOrder.id,
          planCode: pendingOrder.plan_code,
          planName: pendingOrder.plan_name,
          amountPaise: Number(pendingOrder.amount_paise),
          currency: pendingOrder.currency,
        };

        throw error;
      }

      // Same plan: reuse the existing Razorpay order.
      if (pendingOrder.razorpay_order_id) {
        await client.query("COMMIT");
        transactionOpen = false;

        return {
          statusCode: 200,
          data: {
            orderId: pendingOrder.id,
            razorpayOrderId: pendingOrder.razorpay_order_id,
            amountPaise: Number(pendingOrder.amount_paise),
            currency: pendingOrder.currency,
            status: pendingOrder.status,
            keyId: process.env.RAZORPAY_KEY_ID,
            plan: {
              code: pendingOrder.plan_code,
              name: pendingOrder.plan_name,
              durationDays: plan.duration_days,
            },
          },
        };
      }

      // An internal order without a Razorpay order ID is still being created.
      fail(409, "Order creation in progress");
    }

    const inserted = await insertOrder( client, product.id, externalUserId, plan.id, amountPaise, idempotencyKey );

    if (!inserted) {
      fail(409, "Order creation is already in progress. Retry shortly.");
    }

    orderId = inserted.id;

    const razorpayOrder = await razorpay.orders.create({
      amount: amountPaise,
      currency: "INR",
      receipt: String(orderId),
      notes: {
        productCode: product.code,
        planCode: plan.code,
        externalUserId,
        internalOrderId: String(orderId),
      },
    });

    await saveRazorpayOrder(client, orderId, razorpayOrder.id);

    await client.query("COMMIT");
    transactionOpen = false;

    return {
      statusCode: 201,
      data: {
        orderId,
        razorpayOrderId: razorpayOrder.id,
        amountPaise,
        currency: "INR",
        plan: {
          code: plan.code,
          name: plan.name,
          durationDays: plan.duration_days,
        },
          status: "payment_pending",
          keyId: process.env.RAZORPAY_KEY_ID,
        }
      };
  } catch (error) {
    if (transactionOpen && client) {
      await client.query("ROLLBACK").catch(() => {});
      transactionOpen = false;
    }

    if (orderId) {
      await markOrderFailed(orderId).catch((dbError) => {
        console.error("Could not update failed order:", dbError.message);
      });
    }
    throw error;
  } finally {
    client?.release();
  }
};


export const switchOrderService = async ({ product, planCode, externalUserId, pendingOrderId, idempotencyKey }) => {
  const client = await pool.connect();
  let transactionOpen = false;

  try {
    await client.query("BEGIN");
    transactionOpen = true;

    // Serialize order changes for this product/user.
    await client.query(
      `SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))`,
      [String(product.id), String(externalUserId)]
    );

    // console.log("SWITCH ORDER DEBUG:", {
    //   pendingOrderId,
    //   productId: product.id,
    //   externalUserId,
    // });

    // Find and lock the specific pending order.
    const pendingResult = await client.query(
      `SELECT id, plan_id, amount_paise, currency,
        status, razorpay_order_id
        FROM orders
        WHERE id = $1
         AND product_id = $2
         AND external_user_id = $3
        FOR UPDATE`,
      [pendingOrderId, product.id, externalUserId]
    );

    console.log("PENDING ORDER RESULT:", pendingResult.rows);
    const pendingOrder = pendingResult.rows[0];

    if (!pendingOrder) {
      fail(404, "No pending payment");
    }

    if (pendingOrder.status === "paid") {
      fail(409, "Pending order already paid");
    }

    if ( pendingOrder.status !== "payment_pending" || !pendingOrder.razorpay_order_id ) {
      fail(409, "Pending order not switchable");
    }

    // Verify the old order has no captured or unresolved payment.
    await client.query("COMMIT");
    transactionOpen = false;

    let paymentCheck;
    try {
      paymentCheck = await checkExistingRazorpayPayment(pendingOrder.razorpay_order_id);
    } catch (error) {
      const checkError = new Error("Unable to confirm the existing payment status. Please try again.");
      checkError.statusCode = 503;
      checkError.publicMessage = checkError.message;
      throw checkError;
    }

    if (!paymentCheck.safeToSwitch) {
      const paymentError = new Error("The existing payment is not safely resolved. Please check its status before switching.");
      paymentError.statusCode = 409;
      paymentError.publicMessage = paymentError.message;
      paymentError.details = paymentCheck.reason;
      throw paymentError;
    }

    // Recheck the database before changing the old order.
    await client.query("BEGIN");
    transactionOpen = true;

    const latestResult = await client.query(
      `SELECT id, status
       FROM orders
       WHERE id = $1
         AND product_id = $2
         AND external_user_id = $3
       FOR UPDATE`,
      [pendingOrderId, product.id, externalUserId]
    );

    if ( !latestResult.rows[0] || latestResult.rows[0].status !== "payment_pending") {
      fail(409, "Pending order status changed");
    }

    const cancelled = await markPendingOrderCancelled( client, pendingOrderId,product.id, externalUserId);

    if (!cancelled) {
      fail(409, "Pending order couldn't found");
    }

    // Load the selected plan.
    const plan = await findActivePlanForOrder(client, product.id, planCode);

    if (!plan) {
      fail(404, "Active plan not found for this product");
    }

    const amountPaise = Number(plan.effective_price_paise);

    if ( !Number.isSafeInteger(amountPaise) || amountPaise <= 0 ) {
      fail(400, "Selected plan price is invalid");
    }

    // Reject an existing active subscription.
    const activeSubscription = await findActiveSubscription( client, product.id, externalUserId );

    console.log("ACTIVE SUBSCRIPTION:", activeSubscription);

    if (activeSubscription) {
      fail(409, "Active subscription exists");
    }

    const inserted = await insertOrder( client, product.id, externalUserId, plan.id, amountPaise, idempotencyKey);

    if (!inserted) {
      fail(409, "Order creation is already in progress. Retry shortly.");
    }

    const newOrderId = inserted.id;

    const razorpayOrder = await razorpay.orders.create({
      amount: amountPaise,
      currency: "INR",
      receipt: String(newOrderId),
      notes: {
        productCode: product.code,
        planCode: plan.code,
        externalUserId,
        internalOrderId: String(newOrderId),
      },
    });

    await saveRazorpayOrder(client, newOrderId, razorpayOrder.id );

    await client.query("COMMIT");
    transactionOpen = false;

    return {
      statusCode: 201,
      data: {
        orderId: newOrderId,
        razorpayOrderId: razorpayOrder.id,
        amountPaise,
        currency: "INR",
        plan: {
          code: plan.code,
          name: plan.name,
          durationDays: plan.duration_days,
        },
        status: "payment_pending",
        keyId: process.env.RAZORPAY_KEY_ID,
      },
    };
  } catch (error) {
    if (transactionOpen) {
      await client.query("ROLLBACK").catch(() => {});
    }
    throw error;
  } finally {
    client.release();
  }
};


export const upgradeSubscriptionService = async ({ product, externalUserId, targetPlanCode = "ELITE", idempotencyKey}) => {
  
  const client = await pool.connect();

  try {
    await client.query("BEGIN");

    await client.query(
      `SELECT pg_advisory_xact_lock(
        hashtext($1),
        hashtext($2)
      )`,
      [product.id, externalUserId]
    );

    // 1. Fetch the current active subscription.
    const activeSubscription = await findActiveSubscription( client, product.id, externalUserId);

    if (!activeSubscription) {
      fail(409, "Active subscription not found");
    }

    // Prevent purchasing the same plan again.
    if (activeSubscription.plan_code === targetPlanCode) {
      fail(409, "You already have an active subscription.");
    }

    // Only allow PRO -> ELITE upgrade.
    if ( activeSubscription.plan_code !== "PRO" || targetPlanCode !== "ELITE") {
      fail(409, "You already have an active subscription.");
    }

    // 2. Load the target ELITE plan.
    const targetPlan = await findActivePlanForOrder( client, product.id, targetPlanCode);

    if (!targetPlan) {
      fail(404, "Target plan not found");
    }

    if (targetPlan.code !== "ELITE") {
      fail(400, "Invalid upgrade target plan");
    }

    // 3. Calculate remaining PRO subscription time.
    const expiresAt = new Date(activeSubscription.expires_at);
    const remainingMs = expiresAt.getTime() - Date.now();

    if (!Number.isFinite(remainingMs) || remainingMs <= 0) {
      fail(409, "Active subscription expired");
    }

    const originalDurationDays = Number(activeSubscription.duration_days);
    const targetPricePaise = Number(targetPlan.effective_price_paise);
    const amountPaidPaise = Number(activeSubscription.amount_paid_paise);

    // 4. Calculate prorated upgrade price.
    const upgradeAmountPaise = calculateUpgradePricePaise({
      targetPricePaise,
      amountPaidPaise,
      remainingMs,
      originalDurationDays,
    });

    if ( !Number.isSafeInteger(upgradeAmountPaise) || upgradeAmountPaise <= 0) {
      fail(400, "Invaild upgrade amount");
    }

    // 5. Check for an existing order with this idempotency key.
    const existingOrder = await findOrderByIdempotencyKey( client, product.id, externalUserId, idempotencyKey );

    if (existingOrder) {
      if (
        existingOrder.plan_id !== targetPlan.id ||
        Number(existingOrder.amount_paise) !== upgradeAmountPaise
      ) {
        fail(409, "Idempotency key reused");
      }

      if (existingOrder.razorpay_order_id) {
        await client.query("COMMIT");

        return formatExistingOrder(existingOrder);
      }

      fail(409, "Order creation in process");
    }

    // 6. Create the upgrade order in PostgreSQL.
    const order = await insertOrder(
      client,
      product.id,
      externalUserId,
      targetPlan.id,
      upgradeAmountPaise,
      idempotencyKey,
      activeSubscription.currency || "INR"
    );

    if (!order) {
      fail(409, "Order already exist");
    }

    await client.query(
      `UPDATE orders
      SET upgrade_from_subscription_id = $2
      WHERE id = $1
        AND product_id = $3`,
      [
        order.id,
        activeSubscription.id,
        product.id,
      ]
    );

    // 7. Create the corresponding Razorpay order.
    const razorpayOrder = await razorpay.orders.create({
      amount: upgradeAmountPaise,
      currency: activeSubscription.currency || "INR",
      receipt: order.id,
      notes: {
        productId: product.id,
        externalUserId: String(externalUserId),
        orderId: order.id,
        upgradeFrom: "PRO",
        upgradeTo: "ELITE",
        subscriptionId: activeSubscription.id,
      },
    });

    await saveRazorpayOrder( client, order.id, razorpayOrder.id);

    await client.query("COMMIT");

    return {
      statusCode: 201,
      data: {
        orderId: order.id,
        razorpayOrderId: razorpayOrder.id,
        amountPaise: upgradeAmountPaise,
        currency: razorpayOrder.currency,
        plan: {
          code: targetPlan.code,
          name: targetPlan.name,
          durationDays: targetPlan.duration_days,
        },
        status: "payment_pending",
        keyId: process.env.RAZORPAY_KEY_ID,
        planCode: targetPlan.code,
        upgradeFrom: activeSubscription.plan_code,
        upgradeTo: targetPlan.code,
        remainingDays: Math.ceil(
          remainingMs / (24 * 60 * 60 * 1000)
        ),
      },
    };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
};