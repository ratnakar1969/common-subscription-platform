import crypto from "node:crypto";
import { pool } from "../config/postgres.js";
import { razorpay } from "../config/razorpay.js";
import { getOrderForVerification, getPaymentByRazorpayId, saveVerifiedPayment, markOrderAsPaid, getPlanForOrder, getSubscriptionByOrderId, createSubscription, getSubscriptionById, supersedeSubscription} from "../model/verifyPaymentModel.js";

const failure = (statusCode, error, extra = {}) => ({
  statusCode,
  data: { error, ...extra },
});

export const verifyPaymentService = async ({ orderId, razorpayOrderId, razorpayPaymentId, razorpaySignature, productId}) => {
  
  console.log("Signature received:", typeof razorpaySignature);
  console.log("Signature exists:", Boolean(razorpaySignature));
  console.log("Signature length:", razorpaySignature?.length);

  const secret = process.env.RAZORPAY_KEY_SECRET;

  if (!secret) {
    const error = new Error("RAZORPAY_KEY_SECRET is not configured");
    error.code = "PAYMENT_CONFIG_ERROR";
    throw error;
  }

  const client = await pool.connect();
  let transactionOpen = false;

  try {
    await client.query("BEGIN");
    transactionOpen = true;

    // 1. Lock the order belonging to this product.
    const order = await getOrderForVerification(client, orderId, productId);

    if (!order) {
      await client.query("ROLLBACK");
      transactionOpen = false;
      return failure(404, "Order not found");
    }

    if (order.razorpay_order_id !== razorpayOrderId) {
      await client.query("ROLLBACK");
      transactionOpen = false;
      return failure(400, "Razorpay order does not match the internal order");
    }

    if (!["payment_pending", "paid"].includes(order.status)) {
      await client.query("ROLLBACK");
      transactionOpen = false;

      return failure( 409, `Order cannot be verified from status: ${order.status}`);
    }

    // 2. Verify the Razorpay Checkout signature.
    const expectedSignature = crypto
    .createHmac("sha256", secret)
    .update(`${razorpayOrderId}|${razorpayPaymentId}`)
    .digest();

    const receivedSignature = Buffer.from(razorpaySignature, "hex");

    if ( expectedSignature.length !== receivedSignature.length ||
      !crypto.timingSafeEqual(
        expectedSignature,
        receivedSignature
      )
    ) {
      await client.query("ROLLBACK");
      transactionOpen = false;
      return failure(400, "Invalid Razorpay payment signature");
    }

    // 3. Fetch authoritative payment details from Razorpay.
    const payment = await razorpay.payments.fetch(razorpayPaymentId);

    if ( payment.order_id !== order.razorpay_order_id ||
      Number(payment.amount) !== Number(order.amount_paise) ||
      payment.currency !== order.currency.trim()
    ) {
      await client.query("ROLLBACK");
      transactionOpen = false;

      return failure(400, "Payment details do not match the order");
    }

    if (payment.status !== "captured") {
      await client.query("ROLLBACK");
      transactionOpen = false;

      return failure(409, "Payment is not captured yet", {
        paymentStatus: payment.status,
      });
    }

    if ( order.razorpay_payment_id && order.razorpay_payment_id !== payment.id) {
      await client.query("ROLLBACK");
      transactionOpen = false;

      return failure(409,"A different payment is already associated with this order");
    }

    // 4. Make sure this payment isn't linked to another order.
    const existingPayment = await getPaymentByRazorpayId(client, payment.id);

    if (existingPayment && existingPayment.order_id !== order.id) {
      await client.query("ROLLBACK");
      transactionOpen = false;

      return failure(409, "This payment is already linked to another order");
    }

    // 5. Load the plan and validate its duration.
    const plan = await getPlanForOrder(client, order.plan_id, order.product_id);

    if ( !plan ||
      !Number.isInteger(Number(plan.duration_days)) ||
      Number(plan.duration_days) <= 0
    ) {
      await client.query("ROLLBACK");
      transactionOpen = false;

      return failure(409, "The order's subscription plan or duration is invalid");
    }

    // 6. Persist payment details.
    await saveVerifiedPayment(client, order, payment);

    // 7. Mark the order paid, retaining the verified signature.
    await markOrderAsPaid(client, order.id, payment.id, razorpaySignature);

    // 8. Process a normal purchase or a PRO → ELITE upgrade.
    let subscription = await getSubscriptionByOrderId( client, order.id);

    if (!subscription) {
      if (order.upgrade_from_subscription_id) {
        // Lock and validate the original subscription.
        const oldSubscription = await getSubscriptionById( client, order.upgrade_from_subscription_id);

        if (!oldSubscription) {
          await client.query("ROLLBACK");
          transactionOpen = false;
          return failure(409, "ORIGINAL_SUBSCRIPTION_NOT_FOUND");
        }

        if (
          oldSubscription.product_id !== order.product_id ||
          oldSubscription.external_user_id !== order.external_user_id ||
          oldSubscription.status !== "active" ||
          new Date(oldSubscription.expires_at) <= new Date()
        ) {
          await client.query("ROLLBACK");
          transactionOpen = false;
          return failure(409, "ORIGINAL_SUBSCRIPTION_NOT_ACTIVE");
        }

        // Validate the current plan and target plan.
        const currentPlanResult = await client.query(
          `SELECT code
          FROM plans
          WHERE id = $1 AND product_id = $2`,
          [oldSubscription.plan_id, order.product_id]
        );

        const targetPlanResult = await client.query(
          `SELECT code
          FROM plans
          WHERE id = $1 AND product_id = $2`,
          [order.plan_id, order.product_id]
        );

        if (
          currentPlanResult.rows[0]?.code !== "PRO" ||
          targetPlanResult.rows[0]?.code !== "ELITE"
        ) {
          await client.query("ROLLBACK");
          transactionOpen = false;
          return failure(409, "INVALID_UPGRADE");
        }

        // Supersede PRO first to satisfy the unique active index.
        const superseded = await supersedeSubscription( client, oldSubscription.id);

        if (!superseded) {
          await client.query("ROLLBACK");
          transactionOpen = false;
          return failure(409, "ORIGINAL_SUBSCRIPTION_SUPERSEDE_FAILED");
        }

        // Create ELITE once, within the same transaction.
        subscription = await createSubscription(client, order, plan);

        if (
          !subscription ||
          subscription.status !== "active" ||
          !subscription.id
        ) {
          throw new Error("ELITE_SUBSCRIPTION_CREATION_FAILED");
        }
      } else {
        // Normal purchase: preserve existing behavior.
        subscription = await createSubscription(client, order, plan);
      }
    }
    await client.query("COMMIT");
    transactionOpen = false;

    return {
      statusCode: 200,
      data: {
        orderId: order.id,
        razorpayOrderId: order.razorpay_order_id,
        razorpayPaymentId: payment.id,
        orderStatus: "paid",
        paymentStatus: "captured",
        subscription: {
          id: subscription.id,
          status: subscription.status,
          startsAt: subscription.starts_at,
          expiresAt: subscription.expires_at,
        },
        message:
          order.status === "paid"
            ? "Payment already verified; subscription checked successfully"
            : "Payment verified and subscription processed successfully",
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